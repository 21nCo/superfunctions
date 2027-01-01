import type { Adapter } from '@superfunctions/db';
import type { StorageAdapter, StorageObjectStat } from '@superfunctions/storage';
import type { QuotaProvider } from '../upload-sessions/service.js';
import type { Logger } from '../observability/logger.js';
import { resolveStorageTarget, type PolicyRegistry } from '../policies.js';
import { isValidClientFileId } from '../upload-sessions/file-id.js';
import { createFileCommitLock, runFileFnSerialized } from './file-commit-lock.js';
import { respelledKey, storageRef } from '../storage-references.js';
import * as errors from '../errors.js';
import { isVersionOfFile } from './versions.js';
import { noteFile } from './handoff.js';
import { deriveImportId, generateFileGenerationId, isUploadKey, isUploadPartKey, matchesFileGeneration, withoutFileGeneration } from '../ids.js';
import { isGeneratedArtifactKey } from '../processing/artifact-keys.js';
import type { FileRecord, FileVersionRecord, StoredFileVersionRecord } from './service.js';

type ImportedFileRow = FileRecord & { generationId?: string | null };
type ImportedVersionRow = StoredFileVersionRecord;

const canonicalStorageKey = Symbol.for('@superfunctions/storage-local/canonical-key');
type StatWithCanonicalKey = StorageObjectStat & { [canonicalStorageKey]?: { requestedKey: string; key: string } };

/** Policy recorded on an imported file when the caller names none. */
export const DEFAULT_IMPORT_POLICY = 'default';

export interface ImportObjectInput {
  /**
   * Key of the object, already stored in the policy's storage target. A key
   * containing a FileFn version ID (`ver_` and 20 Crockford base32 characters,
   * in any letter case), or ending like a stitched upload object (`.c` and 12
   * hexadecimal characters), is refused: it belongs to an upload. Only an
   * import of it that an earlier version finished still returns its file.
   */
  storageKey: string;
  /** Owner of the new file. */
  principalId: string;
  tenantId: string | null | undefined;
  /** File ID for the new file (client file ID grammar). Omitted: derived from the object. */
  fileId?: string;
  fileName: string;
  mimeType: string;
  /** Expected object size in bytes; the object's HEAD must report exactly this. */
  size: number;
  /** Creation time to keep (ISO 8601 string or Date). Omitted: now. */
  createdAt?: string | Date;
  metadata?: Record<string, unknown>;
  /**
   * Policy of the new file; it decides the storage target the object is read
   * from and the file's visibility. Omitted: `DEFAULT_IMPORT_POLICY`, which
   * resolves like any unregistered policy (default storage target, private).
   */
  policy?: string;
}

export interface ImportObjectResult {
  file: FileRecord;
  version: FileVersionRecord;
  /** False when this object had already been imported and the existing file is returned. */
  created: boolean;
}

export interface ImportObjectDeps {
  db: Adapter;
  storage: StorageAdapter;
  policies?: Pick<PolicyRegistry, 'get'>;
  quota?: QuotaProvider;
  logger?: Logger;
  namespace: string;
  /** The database the host passed, before FileFn's wrappers (default `db`). */
  databaseIdentity?: object;
}

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw errors.invalidRequest(`${field} must be a non-empty string`, { field });
  }
  return value;
}

function reservedUploadKey(storageKey: string) {
  return errors.invalidRequest(
    isUploadPartKey(storageKey)
      ? 'storageKey belongs to a part of a FileFn upload, which cleanup can delete at any time; copy the object to a new key before anything else, then import the copy'
      : 'storageKey belongs to a FileFn upload; copy the object to a new key to import it',
    { field: 'storageKey' },
  );
}

function respelledStorageKey(storageKey: string) {
  return errors.invalidRequest(
    `storageKey names an object that storage keeps under another spelling of the key; import it as ${JSON.stringify(storageKey)}`,
    { field: 'storageKey', storageKey },
  );
}

type ObjectIdentity = Pick<StorageObjectStat, 'key' | 'lastModifiedAt' | 'etag' | 'size'>;

/** Whether two answers for one key show the same object. Without a time of change they do not: an etag may only be a fingerprint of the bytes. */
const isSameObject = (first: ObjectIdentity, second: ObjectIdentity) =>
  Boolean(first.lastModifiedAt) && (['key', 'lastModifiedAt', 'etag', 'size'] as const).every((field) => (first[field] ?? null) === (second[field] ?? null));

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

interface ParsedImport {
  storageKey: string;
  principalId: string;
  tenantId: string | null;
  fileId?: string;
  fileName: string;
  mimeType: string;
  size: number;
  createdAt?: string;
  metadata: Record<string, unknown>;
  policy: string;
}

function parseImportInput(input: ImportObjectInput): ParsedImport {
  if (!isPlainObject(input)) {
    throw errors.invalidRequest('import input must be an object');
  }
  const storageKey = requireText(input.storageKey, 'storageKey');
  const principalId = requireText(input.principalId, 'principalId');
  const fileName = requireText(input.fileName, 'fileName');
  const mimeType = requireText(input.mimeType, 'mimeType');
  const tenantId = input.tenantId ?? null;
  if (tenantId !== null) requireText(tenantId, 'tenantId');
  if (input.fileId !== undefined && !isValidClientFileId(input.fileId)) {
    throw errors.invalidFileId();
  }
  if (typeof input.size !== 'number' || !Number.isSafeInteger(input.size) || input.size < 0) {
    throw errors.invalidRequest('size must be a non-negative integer', { field: 'size' });
  }
  let createdAt: string | undefined;
  if (input.createdAt !== undefined) {
    const parsed = input.createdAt instanceof Date
      ? input.createdAt.getTime()
      : typeof input.createdAt === 'string' ? Date.parse(input.createdAt) : Number.NaN;
    if (Number.isNaN(parsed)) {
      throw errors.invalidRequest('createdAt must be a valid date', { field: 'createdAt' });
    }
    createdAt = new Date(parsed).toISOString();
  }
  if (input.metadata !== undefined && !isPlainObject(input.metadata)) {
    throw errors.invalidRequest('metadata must be a plain object', { field: 'metadata' });
  }
  const policy = input.policy === undefined ? DEFAULT_IMPORT_POLICY : requireText(input.policy, 'policy');
  return {
    storageKey,
    principalId,
    tenantId,
    fileId: input.fileId,
    fileName,
    mimeType,
    size: input.size,
    createdAt,
    metadata: input.metadata ?? {},
    policy,
  };
}

function isStorageNotFound(error: unknown): boolean {
  const err = error as { code?: unknown; name?: unknown; statusCode?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  if (!err || typeof err !== 'object') return false;
  return err.code === 'STORAGE_NOT_FOUND'
    || err.code === 'ENOENT'
    || err.name === 'NotFound'
    || err.name === 'NoSuchKey'
    || err.statusCode === 404
    || err.$metadata?.httpStatusCode === 404;
}

const DUPLICATE_KEY_CODES = new Set<unknown>([
  '23505', // Postgres unique_violation
  'ER_DUP_ENTRY', // MySQL
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_PRIMARYKEY',
  'P2002', // Prisma
  'ADAPTER_DUPLICATE_KEY', // @superfunctions/db DuplicateKeyError
]);

/**
 * Whether a failed insert was refused by a unique constraint, so it did not
 * write its row. Drivers' own errors are checked along the `cause` chain
 * (adapters and query builders wrap them).
 */
export function isDuplicateKeyError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const err = current as { code?: unknown; errno?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (DUPLICATE_KEY_CODES.has(err.code) || err.errno === 1062 || err.name === 'DuplicateKeyError') return true;
    if (typeof err.message === 'string'
      && /duplicate key value violates unique constraint|UNIQUE constraint failed/i.test(err.message)) {
      return true;
    }
    current = err.cause;
  }
  return false;
}

/**
 * Builds `importObject`: registers an object already in storage as a new file
 * and version without copying it. See the FileFn server SDK docs ("Importing
 * existing objects") for the contract.
 *
 * Every import of one object (storage target and key) names the same version
 * ID, so the version row is the record that the object was imported: a rerun
 * finds it and returns the existing file, and of two imports racing on one
 * object only the first version insert succeeds. The `files` row is written
 * first, pointing at that version; a row left by an import interrupted before
 * its version insert is resumed by a rerun with the same file ID (never for an
 * upload's key, which is refused before that), and one left by the loser of a
 * race is removed by it (or by a later rerun of it).
 *
 * Within this process, imports of one object run one at a time (object key),
 * and the file ID claim runs under the per-fileId commit key upload completion
 * uses, so an import never creates a file another import or an upload is
 * creating with the same ID. On adapters without unique constraints these
 * keys are the only guard; with them, the unique `files.fileId` and
 * `fileVersions.versionId` constraints decide across processes.
 */
export function createImportObject(deps: ImportObjectDeps) {
  const { db, storage, policies, quota, logger, namespace } = deps;
  const lock = createFileCommitLock({ db, namespace, databaseIdentity: deps.databaseIdentity });
  // With unique constraints a stuck holder may be overtaken: the inserts still
  // let only one import create the file.
  const evictableAt = lock.uniqueConstraints ? 0 : undefined;

  const findFile = (fileId: string) => db.findOne<ImportedFileRow>({
    model: 'files',
    where: [{ field: 'fileId', operator: 'eq', value: fileId }],
    namespace,
  });
  const findVersion = (versionId: string) => db.findOne<ImportedVersionRow>({
    model: 'fileVersions',
    where: [{ field: 'versionId', operator: 'eq', value: versionId }],
    namespace,
  });
  // The reserved owner 'anonymous' is the provider's unset principal, as for
  // uploads, so a later delete refunds the same account the import charged.
  const recordUsage = (request: ParsedImport, bytes: number) => quota?.recordUsage({
    principalId: request.principalId && request.principalId !== 'anonymous' ? request.principalId : undefined,
    tenantId: request.tenantId ?? undefined,
    bytes,
  });

  /**
   * Whether a version row carries the mark of a file that is gone: a late
   * insert of an earlier import. It never holds the ID against a new import.
   */
  async function isLeftover(version: ImportedVersionRow): Promise<boolean> {
    if (version.generationId == null) return false;
    const file = await findFile(version.fileId);
    return !(file && isVersionOfFile(file, version));
  }

  /**
   * The file this object was already imported as. A `files` row of the caller's
   * file ID that points at the import version but lost it to another file
   * (a race loser interrupted before its cleanup) is removed.
   */
  async function existingImport(
    request: ParsedImport,
    fileId: string,
    version: ImportedVersionRow,
    target: string,
  ): Promise<ImportObjectResult> {
    if (version.fileId !== fileId) {
      await db.deleteMany({
        model: 'files',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'currentVersionId', operator: 'eq', value: version.versionId },
        ],
        namespace,
      });
    }
    const file = await findFile(version.fileId);
    if (!file || !isVersionOfFile(file, version)) {
      // A delete of the file in progress leaves its version without it, and so
      // does a delete that interleaved an import of this object (a known gap,
      // FILE-14): imports of the object then fail until that row is removed.
      throw errors.notFound('File');
    }
    if (file.ownerId !== request.principalId || (file.tenantId ?? null) !== request.tenantId) {
      throw errors.importConflict(request.storageKey, 'owner');
    }
    if (isUploadKey(request.storageKey)) {
      // An earlier server wrote this version, and may have stopped before, or be
      // at, its last check: cleanup may have deleted the object, or that server
      // may remove the version again. A file replaced before this call is an
      // ordinary rerun. One replaced only just before it, by whose move the
      // other import is about to fail, cannot be told apart without a transaction.
      await statImported(request, target);
      const kept = await findVersion(version.versionId);
      const now = await findFile(version.fileId);
      if (!kept || !now || (file.currentVersionId === version.versionId && now.currentVersionId !== version.versionId)) {
        throw reservedUploadKey(request.storageKey);
      }
    }
    return { file: withoutFileGeneration(noteFile(file)), version: withoutFileGeneration(version), created: false };
  }

  async function statImported(request: ParsedImport, target: string): Promise<StorageObjectStat> {
    try {
      return await storage.statObject({ key: request.storageKey, target });
    } catch (err) {
      if (isStorageNotFound(err)) throw errors.importObjectNotFound(request.storageKey);
      throw err;
    }
  }

  /** Whether this is the unfinished import of the same object by the same owner and tenant. */
  const isOwnClaim = (row: FileRecord | null, request: ParsedImport, versionId: string) =>
    row !== null
    && row.currentVersionId === versionId
    && row.ownerId === request.principalId
    && (row.tenantId ?? null) === request.tenantId;

  /** Takes back usage this call recorded; false (and logged) when that failed, so the bytes stay counted. */
  async function takeBackUsage(request: ParsedImport, fileId: string): Promise<boolean> {
    try {
      await recordUsage(request, -request.size);
      return true;
    } catch (error) {
      logger?.warn('Import usage could not be taken back after an import that wrote no version', {
        storageKey: request.storageKey,
        fileId,
        size: request.size,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Confirm the file generation after inserting a version. If the spelling or
   * identity check limited this call to resuming its own import, the file must
   * still point at that import version. Remove only a version this call is
   * known to have inserted. For such a resume, also roll it back if the file
   * cannot be read, so a rerun can finish safely.
   */
  async function confirmClaim(
    request: ParsedImport, fileId: string, versionId: string, generationId: string | null, refusal: errors.FileFnError | undefined, certain: boolean,
  ): Promise<void> {
    let failure: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const current = await findFile(fileId);
        if (current && matchesFileGeneration(generationId, current.generationId)
          && (!refusal || isOwnClaim(current, request, versionId))) {
          return;
        }
        failure = undefined;
        break;
      } catch (error) {
        failure = error;
      }
    }
    if (certain && (failure === undefined || refusal)) {
      const removed = await db.deleteMany({
        model: 'fileVersions',
        where: [
          { field: 'versionId', operator: 'eq', value: versionId },
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'generationId', operator: 'eq', value: generationId },
        ],
        namespace,
      });
      // Whoever removes the version takes its usage back. A delete of the file
      // that removed it without having listed it does not, so it stays counted;
      // one that listed it just before this delete takes it back too.
      if (removed > 0) await takeBackUsage(request, fileId);
    }
    if (failure !== undefined) throw failure;
    if (refusal) throw refusal;
    throw errors.notFound('File');
  }

  /**
   * Claims `fileId` for this import and publishes its version; runs under the
   * object key and the file ID's commit key. A spelling or identity refusal
   * limits it to completing the caller's unfinished import.
   */
  async function claimAndPublish(
    request: ParsedImport,
    fileId: string,
    versionId: string,
    createdAt: string,
    visibility: FileRecord['visibility'],
    refusal: errors.FileFnError | undefined,
    target: string,
  ): Promise<ImportObjectResult> {
    const raced = await findVersion(versionId);
    if (raced && !(await isLeftover(raced))) return existingImport(request, fileId, raced, target);

    // A row of this file ID pointing at the import version was written by an
    // import of this object (an interrupted one, or a concurrent one with the
    // same file ID) and is resumed, for the same owner only; any other row is
    // another file (an upload's, or another object's import).
    const assertResumable = (row: FileRecord) => {
      if (row.currentVersionId !== versionId) {
        throw errors.importConflict(request.storageKey, 'fileId', fileId);
      }
      if (row.ownerId !== request.principalId || (row.tenantId ?? null) !== request.tenantId) {
        throw errors.importConflict(request.storageKey, 'owner');
      }
    };

    let file = await findFile(fileId);
    if (file) assertResumable(file);
    if (!file) {
      if (refusal) throw refusal;
      const data: ImportedFileRow = {
        fileId,
        generationId: generateFileGenerationId(),
        currentVersionId: versionId,
        ownerId: request.principalId,
        tenantId: request.tenantId,
        visibility,
        policy: request.policy,
        mimeType: request.mimeType,
        size: request.size,
        name: request.fileName,
        metadata: request.metadata,
        createdAt,
        updatedAt: createdAt,
      };
      try {
        file = (await db.create<ImportedFileRow>({ model: 'files', data, namespace })) ?? data;
      } catch (err) {
        // Lost the insert to another writer of this file ID: re-read its row.
        file = await findFile(fileId);
        if (!file) throw err;
        assertResumable(file);
      }
    }

    // Resolve the version slot before recording usage. A failed read here
    // says nothing about whether a concurrent import wrote a version.
    const held = await findVersion(versionId);
    if (held && !(await isLeftover(held))) return existingImport(request, fileId, held, target);

    // Usage is recorded before the version insert, so the version row also
    // records that it was: a rerun after a failed or interrupted record finds no
    // version and records it, and one after the insert records nothing. A failed
    // insert takes the record back only when it is known not to have written
    // its row (see `afterFailedInsert`); every other doubt keeps the record, so
    // usage is only ever over-counted, never lost.
    await recordUsage(request, request.size);
    // The file may have been deleted while usage was recorded. No version insert
    // was tried yet, so the usage is taken back whichever way this fails.
    if (refusal) {
      try {
        if (!isOwnClaim(await findFile(fileId), request, versionId)) throw refusal;
      } catch (error) {
        await takeBackUsage(request, fileId);
        throw error;
      }
    }
    const generationId = file.generationId ?? null;
    const version: ImportedVersionRow = {
      versionId,
      fileId,
      generationId,
      storageKey: request.storageKey,
      storageTarget: target,
      mimeType: request.mimeType,
      size: request.size,
      checksumSha256Base64: null,
      createdAt,
    };
    let created: ImportedVersionRow;
    try {
      created = await writeVersion({ ...version, tenantId: request.tenantId }, held);
    } catch (err) {
      const settled = await afterFailedInsert(request, fileId, versionId, err, file, target);
      if (settled.created) await confirmClaim(request, fileId, versionId, generationId, refusal, false);
      return settled;
    }
    await confirmClaim(request, fileId, versionId, generationId, refusal, true);
    return { file, version: created, created: true };
  }

  /**
   * Inserts the import's version, or puts it in the place of a leftover (see
   * isLeftover) that holds its ID.
   */
  async function writeVersion(
    version: ImportedVersionRow & { tenantId: string | null },
    held: ImportedVersionRow | null,
  ): Promise<ImportedVersionRow> {
    const { versionId } = version;
    if (!held) {
      try {
        return (await db.create<ImportedVersionRow>({ model: 'fileVersions', data: version, namespace })) ?? version;
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
        try {
          held = await findVersion(versionId);
          if (held && !(await isLeftover(held))) held = null;
        } catch {
          // Keep the evidence that the database rejected this call's write.
          throw error;
        }
        if (!held) throw error;
      }
    }
    // Conditional on the leftover's mark: a row that fits its file stays.
    const replaced = await db.updateMany({
      model: 'fileVersions',
      where: [
        { field: 'versionId', operator: 'eq', value: versionId },
        { field: 'generationId', operator: 'eq', value: held.generationId },
      ],
      data: version,
      namespace,
    });
    // Another import holds the ID by now (see afterFailedInsert).
    if (!replaced) throw Object.assign(new Error(`Version ${versionId} already exists`), { code: 'ADAPTER_DUPLICATE_KEY' });
    return version;
  }

  /**
   * Settles a version insert that threw after this call recorded usage. The
   * insert is known not to have written its row when no row of the version
   * exists, when the row names another file (another import won the object),
   * or when the database refused the insert as a duplicate (an import in
   * another process with this file ID won). Only then is the record taken
   * back. A row of this file ID after any other error is this call's own
   * insert whose response was lost: the file is created, and its usage stays.
   */
  async function afterFailedInsert(
    request: ParsedImport,
    fileId: string,
    versionId: string,
    insertError: unknown,
    file: ImportedFileRow,
    target: string,
  ): Promise<ImportObjectResult> {
    // The insert's error is the one to report when the take-back fails. The
    // bytes stay counted, as after a stop between the record and the insert; a
    // rerun that finds the winner's version records nothing more.
    const duplicate = isDuplicateKeyError(insertError);
    if (duplicate && !(await takeBackUsage(request, fileId))) throw insertError;
    const found = await findVersion(versionId);
    if (!duplicate) {
      if (found && found.fileId === fileId && (found.generationId ?? null) === (file.generationId ?? null)) {
        return { file, version: found, created: true };
      }
      if (!(await takeBackUsage(request, fileId))) throw insertError;
    }
    if (!found) throw insertError;
    return existingImport(request, fileId, found, target);
  }

  return async function importObject(input: ImportObjectInput): Promise<ImportObjectResult> {
    const request = parseImportInput(input);
    const registered = policies?.get(request.policy);
    if (input.policy !== undefined && !registered) {
      throw errors.policyNotFound(request.policy);
    }
    const target = resolveStorageTarget(registered ?? {});
    const ref = storageRef(target, request.storageKey);
    const versionId = deriveImportId('ver', ref);
    const fileId = request.fileId ?? deriveImportId('file', ref);

    const imported = await findVersion(versionId);
    if (imported && !(await isLeftover(imported))) return existingImport(request, fileId, imported, target);
    // A new import never binds an object in the generated-artifact namespace; a retry of an earlier import still resolves above.
    if (isGeneratedArtifactKey(request.storageKey)) {
      throw errors.invalidRequest('storageKey is in the namespace FileFn keeps for generated artifacts', { field: 'storageKey' });
    }
    // Nor an upload's own object, which cleanup may be deleting: after its
    // reference lookup it would not see the import. The shape of the key decides,
    // since the session row may already be gone; a stitched object's key counts
    // without a version ID, as sessions from before per-version keys have none.
    // An import an earlier version registered but did not finish is refused too:
    // a delete that found the object unused could still remove it.
    if (isUploadKey(request.storageKey)) throw reservedUploadKey(request.storageKey);

    let stat = await statImported(request, target);
    // A different spelling can hide an upload key from the request check.
    if (isUploadKey(stat.key)) throw reservedUploadKey(stat.key);

    // Copied: the adapter may return one object for every answer and change it.
    const first: ObjectIdentity = { key: stat.key, lastModifiedAt: stat.lastModifiedAt, etag: stat.etag, size: stat.size };
    // A wrapper may forward a marker for a private key it passed to the local adapter.
    const canonical = (stat as StatWithCanonicalKey)[canonicalStorageKey];
    const respelled = canonical?.requestedKey === request.storageKey && canonical.key === stat.key && canonical.key !== request.storageKey
      ? canonical.key
      : await respelledKey(storage, target, request.storageKey, stat.key);
    let refusal: errors.FileFnError | undefined;
    if (typeof respelled === 'string') refusal = respelledStorageKey(respelled);
    if (respelled === null) {
      // Private to the adapter, or deleted, replaced or put back since the first answer.
      const again = await statImported(request, target);
      if (isUploadKey(again.key)) throw reservedUploadKey(again.key);
      if (!isSameObject(first, again)) {
        refusal = errors.invalidRequest('storage reports another key for storageKey, and its object may have changed during the import; try again (the adapter must report lastModifiedAt)', { field: 'storageKey' });
      }
      stat = again;
    }
    // For other keys only, the same owner and tenant can resume a prior claim.
    if (refusal && !isOwnClaim(await findFile(fileId), request, versionId)) throw refusal;
    if (stat.size !== request.size) {
      throw errors.importSizeMismatch(request.storageKey, request.size, stat.size);
    }

    const createdAt = request.createdAt ?? new Date().toISOString();
    const visibility = registered?.visibility ?? 'private';
    // Keys: the object's, then the file ID's (upload completion never holds a
    // file key while waiting for another key, so the order cannot deadlock).
    const outcome = await runFileFnSerialized(
      `import\u0000${lock.scope}\u0000${versionId}`,
      () => runFileFnSerialized(
        lock.fileKey(fileId),
        () => claimAndPublish(request, fileId, versionId, createdAt, visibility, refusal, target),
        lock.importOptions(evictableAt),
      ),
      { evictableAt, keepWaiting: true },
    );

    if (outcome.created) {
      logger?.info('Storage object imported', {
        fileId: outcome.file.fileId,
        versionId,
        size: request.size,
      });
    }
    return {
      file: withoutFileGeneration(noteFile(outcome.file)),
      version: withoutFileGeneration(outcome.version),
      created: outcome.created,
    };
  };
}
