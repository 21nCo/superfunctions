import type { Adapter, RelatedPageFilter, WhereClause } from '@superfunctions/db';
import { AdapterErrorCode } from '@superfunctions/db';
import { getStorageCapabilities, type StorageAdapter } from '@superfunctions/storage';
import type { FileProviderContext } from '@superfunctions/files';
import type { FileFnEventEmitter } from '../events.js';
import type { Logger } from '../observability/logger.js';
import { COMPLETED_PUBLICATION_UPDATE_ATTEMPTS, completedPublicationWhere, FILE_DELETED_CLAIM, type QuotaProvider } from '../upload-sessions/service.js';
import { resolveArtifactStorageTarget, resolveStorageTarget, type PolicyRegistry } from '../policies.js';
import { contentTypeEssence, isInlineSafeContentType, signedDownloadConstraints } from '../download-headers.js';
import * as errors from '../errors.js';
import { createFileDeletedEvent } from '../events.js';
import { artifactSourceOf } from '../processing/client-artifacts.js';
import {
  DISPLACED_OBJECT_KIND,
  PROCESSING_RUN_KIND,
  UPLOAD_INTENT_KIND,
  recordFileDeletionObject,
  recordedStorageTarget,
} from '../processing/service.js';
import { findImportedKeys, findReferencedStorageRefs, isObjectAlreadyDeleted, isUploadAbsent, parseStorageRef, storageRef } from '../storage-references.js';
import { createImportObject } from './import.js';
import { noteFile } from './handoff.js';
import { findFileVersion, hasSameGeneration, isVersionOfFile, requireVersionStorageTarget, versionStorageTarget } from './versions.js';
import { isUploadKey, withoutFileGeneration } from '../ids.js';
import { createListCursorSealer, isSealedListCursor, type ListCursorKey, type ListCursorSealer } from './list-cursor.js';
import { isGrantExpired } from '../authz/grant-expiry.js';
import { isAnonymousContext, isFileOwner } from '../authz/ownership.js';

/** Kinds of the rows recording an artifact object no artifact row names (see the processing service). */
const RECORD_KINDS = [DISPLACED_OBJECT_KIND, UPLOAD_INTENT_KIND];

export interface FileRecord {
  fileId: string;
  currentVersionId: string;
  ownerId: string;
  tenantId: string | null;
  visibility: 'private' | 'shared' | 'public';
  policy: string;
  mimeType: string;
  size: number;
  name: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface FileVersionRecord {
  versionId: string;
  fileId: string;
  storageKey: string;
  mimeType: string;
  size: number;
  checksumSha256Base64: string | null;
  createdAt: string;
}

export type StoredFileVersionRecord = FileVersionRecord & { generationId?: string | null; storageTarget?: string | null };

interface FileArtifactRecord {
  generationId?: string | null;
  artifactId: string;
  fileId: string;
  versionId: string;
  kind: string;
  storageKey: string;
  mimeType: string;
  size?: number | null;
  createdAt?: string;
  metadata?: Record<string, unknown>;
}

interface UploadSessionRecord {
  uploadSessionId: string;
  status: 'pending' | 'in_progress' | 'completing' | 'publishing' | 'completed' | 'aborted' | 'refused' | 'expired';
  admission?: string | null;
  completionClaim?: string | null;
  completionPublication?: (Record<string, unknown> & { fileDeleted?: boolean }) | null;
  policy: string;
  uploadMode: string;
  storageKey: string;
  storageUploadId: string | null;
  uploadtarget?: string | null;
  completionVersionId?: string | null;
}

interface UploadPartRecord {
  partNumber: number;
}

interface FilePermissionGrantRecord {
  fileId: string;
  userId?: string;
  tenantId?: string | null;
  canRead?: boolean;
  canShare?: boolean;
  expiresAt?: string | null;
}

export interface Authorizer {
  canRead(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
  canWrite(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
  canDelete(file: FileRecord, ctx: FileProviderContext): Promise<boolean>;
}

export interface FileServiceConfig {
  db: Adapter;
  storage: StorageAdapter;
  policies?: Pick<PolicyRegistry, 'get'> & Partial<Pick<PolicyRegistry, 'list'>>;
  events: FileFnEventEmitter;
  logger?: Logger;
  quota?: QuotaProvider;
  authorizer?: Authorizer;
  namespace?: string;
  signedUrlTtlSeconds?: number;
  /**
   * Bounds the rows one list request looks at. See `FileFnConfig.listScanLimit`.
   */
  listScanLimit?: number;
  /**
   * Seals list cursors. Required with an `authorizer`. See `FileFnConfig.listCursorKey`.
   */
  listCursorKey?: ListCursorKey;
  /** The database the host passed, before FileFn's wrappers (default `db`); see `createFileCommitLock`. */
  databaseIdentity?: object;
}

interface CursorTuple {
  updatedAt: string;
  fileId: string;
}

/**
 * A list cursor: the position `(updatedAt, fileId)` a page resumes after. Its
 * `updatedAt` is the stored string of the row it names, as written, and the
 * store query starts from that string (see `listsBeforeInEveryStore`).
 */
type ListCursor = CursorTuple;

/** The default `listScanLimit`. */
export const DEFAULT_LIST_SCAN_LIMIT = 500;

export type FileReadResult = FileRecord & {
  versionId?: string;
  versionCreatedAt?: string;
  checksumSha256Base64?: string | null;
  storageKey?: string;
};

type RenderIntent = 'thumbnail' | 'preview' | 'full' | 'download';
type RenderState = 'ready' | 'processing' | 'pending-local' | 'unsupported';
type RenderPlaceholderKind = 'generic-file' | 'pdf-processing' | 'unsupported-preview';

interface RenderDescriptor {
  fileId: string;
  versionId: string;
  intent: RenderIntent;
  state: RenderState;
  mimeType: string;
  name: string;
  size: number;
  source:
    | {
        mode: 'artifact';
        artifactId: string;
        artifactKind: string;
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'original';
        url: string;
        headers?: Record<string, string>;
      }
    | {
        mode: 'placeholder';
        placeholderKind: RenderPlaceholderKind;
      };
  warnings?: string[];
}

function createDefaultAuthorizer(): Authorizer {
  return {
    async canRead(file, ctx) {
      if (file.visibility === 'public') return true;
      if (isFileOwner(file, ctx)) return true;
      if (file.visibility === 'shared' && file.tenantId && file.tenantId === ctx.tenantId) return true;
      return false;
    },
    async canWrite(file, ctx) {
      return isFileOwner(file, ctx);
    },
    async canDelete(file, ctx) {
      return isFileOwner(file, ctx);
    },
  };
}

/**
 * List order is `updatedAt` newest first, then file ID ascending, both as the
 * store orders those columns: every read resumes in the store's order from the
 * stored strings of the row a page ended on, never from a rewritten form of
 * them, so paging moves strictly past that row and reaches each row once.
 * The uniform UTC ISO form the TypeScript server writes sorts by time under
 * any collation. A row stored in another valid form (the Python server's
 * `isoformat()`, such as `…00.123456+00:00` or `…00+00:00`) sorts among rows
 * of the same second as the store's collation says: code-unit order puts `+`
 * before `.`, ICU and UCA collations (Postgres ICU, MySQL `utf8mb4_0900_*`)
 * the reverse. FileFn so orders two such values only through the store
 * (`storeFirstHead`), and itself only the pairs every store orders alike.
 */

/** An ISO date and second, `YYYY-MM-DDTHH:MM:SS`, that every form of `updatedAt` starts with. */
const ISO_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?!\d)/;

/** The ISO second `updatedAt` starts with, if any. */
function isoSecond(updatedAt: string): string | undefined {
  return ISO_SECOND.exec(updatedAt)?.[0];
}

/** `updatedAt` with each digit replaced by 0: values of one shape differ only in digits, at the same places. */
function digitShape(updatedAt: string): string {
  return updatedAt.replace(/\d/g, '0');
}

/**
 * Whether every store lists stored `updatedAt` `a` before `b` (`a` is newer),
 * whatever its collation: both start with an ISO second and `a`'s is later, or
 * both have one shape (as every value one writer stores does) and `a` has the
 * larger digit where they first differ. Collations order digits alike, and
 * runs of digits of equal length alike. Any other pair the store orders.
 */
function listsBeforeInEveryStore(a: string, b: string): boolean {
  const secondA = isoSecond(a);
  const secondB = isoSecond(b);
  if (secondA !== undefined && secondB !== undefined && secondA !== secondB) return secondA > secondB;
  return a > b && digitShape(a) === digitShape(b);
}

function encodeCursor(position: CursorTuple): string {
  const tuple: CursorTuple = { updatedAt: position.updatedAt, fileId: position.fileId };
  return Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url');
}

function positionOf(file: FileRecord): CursorTuple {
  return { updatedAt: file.updatedAt, fileId: file.fileId };
}

/** A row's position as one string, to tell the rows of one file ID read at different times apart. */
function listHeadKey(position: CursorTuple): string {
  return JSON.stringify([position.updatedAt, position.fileId]);
}

/**
 * The cursor at `position`, or null when its `updatedAt` is not a date. The
 * `updatedAt` is kept as given: rewriting it (to `toISOString()`, say) would
 * resume from another string than the row's own and, for a row stored in
 * another form, read that row again.
 */
function toListCursor(position: CursorTuple): ListCursor | null {
  if (!Number.isFinite(Date.parse(position.updatedAt))) return null;
  return { updatedAt: position.updatedAt, fileId: position.fileId };
}

/** Longest file ID a list cursor may name; longer ones are not file IDs FileFn writes. */
const MAX_CURSOR_FILE_ID_LENGTH = 256;

/**
 * Whether a list cursor's file ID can be bound in a store query: at most
 * `MAX_CURSOR_FILE_ID_LENGTH` characters, none of them a control character
 * (Postgres refuses NUL in text). A cursor naming anything else lists from
 * the start, as a cursor naming no file always has.
 */
function isCursorFileId(value: string): boolean {
  return value.length <= MAX_CURSOR_FILE_ID_LENGTH && !/\p{Cc}/u.test(value) && !hasLoneSurrogate(value);
}

/** Whether `value` holds a UTF-16 surrogate without its pair, which no store binds as text. */
function hasLoneSurrogate(value: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

function tryParseCursor(cursor: string): CursorTuple | null {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<CursorTuple>;
    if (typeof decoded.updatedAt === 'string' && typeof decoded.fileId === 'string') {
      return { updatedAt: decoded.updatedAt, fileId: decoded.fileId };
    }
  } catch {
    // Fall through for legacy/plain cursor support.
  }
  return null;
}

/**
 * Whether a list cursor's `updatedAt` can be bound in a store query: at most
 * 64 characters, none of them a control character. `Date.parse` accepts a
 * date followed by NUL, which Postgres refuses in text, so such a cursor
 * lists from the start.
 */
function isCursorUpdatedAt(value: string): boolean {
  return value.length <= 64 && !/\p{Cc}/u.test(value) && !hasLoneSurrogate(value);
}

/** The cursor at a decoded position whose values a store query can bind, or null. */
function toBoundListCursor(updatedAt: string, fileId: string): ListCursor | null {
  if (!isCursorFileId(fileId) || !isCursorUpdatedAt(updatedAt)) return null;
  return toListCursor({ updatedAt, fileId });
}

/** What a sealed list cursor is bound to: the caller's tenant and principal. */
function listCursorBinding(ctx: FileProviderContext): string {
  return JSON.stringify([ctx.tenantId ?? null, ctx.principalId ?? null]);
}

/**
 * A position no row has, sealed when a request with an `authorizer` spent its
 * whole budget on a cursor it can't resume from. It is no date, so it opens
 * to no position and lists from the start.
 */
const LIST_START: CursorTuple = { updatedAt: '', fileId: '' };

/** Most file IDs one `fileId in` filter binds (D1 binds at most 100 parameters per statement). */
const LIST_GRANT_CHUNK = 90;

/**
 * The files matching one store filter, read in list order from a position in
 * bounded batches. `position` is where the next read starts; while `inGroup`,
 * rows of its `updatedAt` group after its file ID may remain.
 */
interface ListStream {
  where: WhereClause[];
  buffer: FileRecord[];
  position: CursorTuple | null;
  inGroup: boolean;
  done: boolean;
}

/**
 * A list request's read grants. `named` holds the file IDs the grant lookup at
 * the start of the request found readable. File rows are read after it, so a
 * file deleted since (which removes its grants) and created again under the
 * same ID, by another owner, would still match one. A row listed only because
 * of a grant is listed when a grant read after that row was read still
 * allows it (`confirmed`); `checked` holds the rows whose grants were read.
 * Both hold rows, not IDs, so a confirmation never carries over to another
 * row read later under the same ID.
 */
interface ListGrants {
  named: Set<string>;
  checked: WeakSet<FileRecord>;
  confirmed: WeakSet<FileRecord>;
}

function listGrants(named: Set<string>): ListGrants {
  return { named, checked: new WeakSet(), confirmed: new WeakSet() };
}

/** One built-in rule's store filter; a grant rule's stream starts with a small batch. */
interface ListRule {
  where: WhereClause[];
  grant: boolean;
}

function listStream(where: WhereClause[], cursor: ListCursor | null): ListStream {
  return {
    where,
    buffer: [],
    position: cursor ? { updatedAt: cursor.updatedAt, fileId: cursor.fileId } : null,
    inGroup: cursor !== null,
    done: false,
  };
}

function proxyPartKey(storageKey: string, partNumber: number): string {
  return `${storageKey}.part${partNumber}`;
}

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

function isPdfMimeType(mimeType: string): boolean {
  return mimeType === 'application/pdf';
}

function isMediaPreviewMimeType(mimeType: string): boolean {
  return mimeType.startsWith('audio/') || mimeType.startsWith('video/');
}

const SVG_MIME_TYPE = 'image/svg+xml';

/** The raster artifact kinds an SVG renders from, in order of preference per intent. */
const SVG_RENDER_KINDS = {
  thumbnail: ['thumbnail-small', 'thumbnail-medium'],
  preview: ['thumbnail-large', 'render-full'],
  full: ['render-full', 'thumbnail-large'],
} as const satisfies Record<'thumbnail' | 'preview' | 'full', readonly string[]>;

function selectArtifactByKind(
  artifacts: FileArtifactRecord[],
  preferredKinds: readonly string[],
): FileArtifactRecord | null {
  for (const kind of preferredKinds) {
    const found = artifacts.find((artifact) => artifact.kind === kind);
    if (found) {
      return found;
    }
  }
  return null;
}

export function createFileService(config: FileServiceConfig) {
  return createFileServiceWithDownloadReader(config).files;
}

/** The FileService and its internal readers for downloads. */
export function createFileServiceWithDownloadReader(config: FileServiceConfig) {
  const {
    db,
    storage,
    policies,
    events,
    logger,
    quota,
    authorizer = createDefaultAuthorizer(),
    namespace = 'filefn',
    signedUrlTtlSeconds = 900,
    listScanLimit = DEFAULT_LIST_SCAN_LIMIT,
  } = config;
  const usesBuiltInReadRules = config.authorizer === undefined;

  if (!Number.isSafeInteger(listScanLimit) || listScanLimit < 1) {
    throw new TypeError('listScanLimit must be a positive integer');
  }
  if (!usesBuiltInReadRules && config.listCursorKey === undefined) {
    throw new TypeError('listCursorKey is required with a custom authorizer');
  }
  const listCursorSealer = config.listCursorKey === undefined
    ? undefined
    : createListCursorSealer(config.listCursorKey);

  async function getReadableGrantFileIds(ctx: FileProviderContext): Promise<Set<string>> {
    if (!ctx.principalId) {
      return new Set<string>();
    }

    const findMany = (db as Partial<Adapter>).findMany;
    if (typeof findMany !== 'function') {
      return new Set<string>();
    }

    const grants: FilePermissionGrantRecord[] = [];
    grants.push(...await findMany.call(db, {
      model: 'filePermissions',
      where: [{ field: 'userId', operator: 'eq', value: ctx.principalId }],
      namespace,
    }) as FilePermissionGrantRecord[]);
    if (ctx.tenantId) {
      grants.push(...await findMany.call(db, {
        model: 'filePermissions',
        where: [{ field: 'tenantId', operator: 'eq', value: ctx.tenantId }],
        namespace,
      }) as FilePermissionGrantRecord[]);
    }

    const readable = new Set<string>();
    for (const grant of grants) {
      if (isReadableGrantFor(grant, ctx)) readable.add(grant.fileId);
    }

    return readable;
  }

  function isReadableGrantFor(grant: FilePermissionGrantRecord | undefined, ctx: FileProviderContext): boolean {
    if (!grant?.canRead || isGrantExpired(grant.expiresAt)) return false;
    return grant.userId === ctx.principalId || Boolean(grant.tenantId && grant.tenantId === ctx.tenantId);
  }

  /**
   * The IDs among `fileIds` (at most `LIST_GRANT_CHUNK`, all named by the
   * request's grant lookup) whose grants still let the caller read them, as
   * they are now: one read of grants to the caller and, with a tenant, one of
   * grants to its tenant.
   */
  async function readListGrants(ctx: FileProviderContext, fileIds: string[]): Promise<Set<string>> {
    const confirmed = new Set<string>();
    if (fileIds.length === 0 || !ctx.principalId) return confirmed;
    const ids = new Set(fileIds);
    const holders: WhereClause[] = [{ field: 'userId', operator: 'eq', value: ctx.principalId }];
    if (ctx.tenantId) holders.push({ field: 'tenantId', operator: 'eq', value: ctx.tenantId });
    for (const holder of holders) {
      const rows = await db.findMany<FilePermissionGrantRecord>({
        model: 'filePermissions',
        where: [{ field: 'fileId', operator: 'in', value: fileIds }, holder],
        namespace,
      });
      for (const grant of rows) {
        if (ids.has(grant.fileId) && isReadableGrantFor(grant, ctx)) confirmed.add(grant.fileId);
      }
    }
    return confirmed;
  }

  /**
   * Whether a grant read now still lets the caller read `file`, a legacy
   * cursor's row read after the grant lookup. The answer is for this row
   * only: it confirms no page row read later under the same ID.
   */
  async function confirmListGrant(ctx: FileProviderContext, grants: ListGrants, file: FileRecord): Promise<boolean> {
    if (!grants.named.has(file.fileId)) return false;
    return (await readListGrants(ctx, [file.fileId])).has(file.fileId);
  }

  /**
   * The rows among `rows` (read after the grant lookup) listed only because of
   * a grant (`byGrant`) whose grant is gone: the unconfirmed ones are read in
   * chunks of `LIST_GRANT_CHUNK`, so a page of granted rows costs about two
   * grant reads per `LIST_GRANT_CHUNK` rows.
   */
  async function revokedListGrants(
    ctx: FileProviderContext,
    grants: ListGrants,
    rows: FileRecord[],
    byGrant: (file: FileRecord) => boolean,
  ): Promise<Set<FileRecord>> {
    const granted = rows.filter((file) => grants.named.has(file.fileId) && byGrant(file));
    const pending = granted.filter((file) => !grants.checked.has(file));
    const ids = [...new Set(pending.map((file) => file.fileId))];
    const confirmed = new Set<string>();
    for (let i = 0; i < ids.length; i += LIST_GRANT_CHUNK) {
      for (const id of await readListGrants(ctx, ids.slice(i, i + LIST_GRANT_CHUNK))) confirmed.add(id);
    }
    for (const file of pending) {
      grants.checked.add(file);
      if (confirmed.has(file.fileId)) grants.confirmed.add(file);
    }
    return new Set(granted.filter((file) => !grants.confirmed.has(file)));
  }

  async function canReadFile(
    file: FileRecord,
    ctx: FileProviderContext,
    readableGrantFileIds?: Set<string>
  ): Promise<boolean> {
    if (await authorizer.canRead(withoutFileGeneration(file), ctx)) {
      return true;
    }

    if (readableGrantFileIds?.has(file.fileId)) {
      return true;
    }

    return false;
  }

  /**
   * The store filters for the files the built-in read rules list for the
   * caller, one AND-only filter per rule so every adapter can run it and an
   * index can serve its order: public and (with a tenant) shared files of the
   * caller's tenant, the caller's own files in that tenant, and the files
   * named by their readable grants, at most `LIST_GRANT_CHUNK` IDs per filter.
   * A caller without a tenant matches files without one. A guest (no
   * principal, or the shared `anonymous` one) lists only the public files of
   * its tenant, with or without a tenant, and no grants.
   */
  function builtInListFilters(
    ctx: FileProviderContext,
    readableGrantFileIds: Set<string>,
  ): ListRule[] {
    const tenantId = ctx.tenantId || null;
    const tenant: WhereClause = { field: 'tenantId', operator: 'eq', value: tenantId };
    const filters: ListRule[] = [
      { where: [tenant, { field: 'visibility', operator: 'eq', value: 'public' }], grant: false },
    ];
    if (isAnonymousContext(ctx)) return filters;
    if (tenantId) filters.push({ where: [tenant, { field: 'visibility', operator: 'eq', value: 'shared' }], grant: false });
    filters.push({ where: [{ field: 'ownerId', operator: 'eq', value: ctx.principalId }, tenant], grant: false });
    const grantIds = [...readableGrantFileIds].sort();
    for (let i = 0; i < grantIds.length; i += LIST_GRANT_CHUNK) {
      filters.push({ where: [{ field: 'fileId', operator: 'in', value: grantIds.slice(i, i + LIST_GRANT_CHUNK) }], grant: true });
    }
    return filters;
  }

  /**
   * The rules of `builtInListFilters` other than grants, checked on a row the
   * store returned; `confirmListGrant` checks a granted row.
   */
  function isListedByBuiltInRules(file: FileRecord, ctx: FileProviderContext): boolean {
    const guest = isAnonymousContext(ctx);
    const fileTenantId = file.tenantId || null;
    if (fileTenantId !== (ctx.tenantId || null)) return false;
    if (file.visibility === 'public') return true;
    if (guest) return false;
    if (file.visibility === 'shared' && fileTenantId) return true;
    return isFileOwner(file, ctx);
  }

  /**
   * Reads the stream's next batch of at most `batchSize` rows into its buffer,
   * in list order. Every read is bounded and served by a `(…, updatedAt,
   * fileId)` index without a sort: inside an `updatedAt` group it reads on by
   * the keyset (`updatedAt = t AND fileId > f`, ascending); past it, the newest older rows by a backward index scan
   * (`updatedAt < t`, both columns descending). Groups that read holds whole
   * are reversed into list order; the last one may continue past the read, so
   * it is read again from its start by the keyset.
   */
  async function readListBatch(stream: ListStream, batchSize: number): Promise<void> {
    const position = stream.position;
    if (position && stream.inGroup) {
      const rows = await db.findMany<FileRecord>({
        model: 'files',
        where: [
          ...stream.where,
          { field: 'updatedAt', operator: 'eq', value: position.updatedAt },
          { field: 'fileId', operator: 'gt', value: position.fileId },
        ],
        orderBy: [{ field: 'fileId', direction: 'asc' }],
        limit: batchSize,
        namespace,
      });
      const last = rows[rows.length - 1];
      if (last && last.fileId === position.fileId) {
        // A store that ignored the keyset would return the same rows again.
        stream.done = true;
        return;
      }
      stream.buffer.push(...rows);
      if (last) stream.position = { updatedAt: position.updatedAt, fileId: last.fileId };
      if (rows.length < batchSize) stream.inGroup = false;
      return;
    }
    const rows = await db.findMany<FileRecord>({
      model: 'files',
      where: position
        ? [...stream.where, { field: 'updatedAt', operator: 'lt', value: position.updatedAt }]
        : stream.where,
      orderBy: [
        { field: 'updatedAt', direction: 'desc' },
        { field: 'fileId', direction: 'desc' },
      ],
      limit: batchSize,
      namespace,
    });
    if (position && rows.some((row) =>
      row.updatedAt === position.updatedAt || listsBeforeInEveryStore(row.updatedAt, position.updatedAt))) {
      // A store that ignored the bound would return the same rows again. A
      // row only the store's collation orders after the bound is its order.
      stream.done = true;
      return;
    }
    const cut = rows.length < batchSize ? undefined : rows[rows.length - 1].updatedAt;
    let group: FileRecord[] = [];
    for (const row of rows) {
      if (row.updatedAt === cut) break;
      if (group.length > 0 && row.updatedAt !== group[0].updatedAt) {
        stream.buffer.push(...group.reverse());
        group = [];
      }
      group.push(row);
    }
    stream.buffer.push(...group.reverse());
    if (cut === undefined) {
      stream.done = true;
    } else {
      stream.position = { updatedAt: cut, fileId: '' };
      stream.inGroup = true;
    }
  }

  /** The file with exactly this ID; a store comparing file IDs case-insensitively may return another. */
  async function findListAnchor(fileId: string): Promise<FileRecord | null> {
    const anchor = await db.findOne<FileRecord>({
      model: 'files',
      where: [{ field: 'fileId', operator: 'eq', value: fileId }],
      namespace,
    });
    return anchor?.fileId === fileId ? anchor : null;
  }

  async function openSealedCursor(raw: string, ctx: FileProviderContext): Promise<ListCursor | null> {
    const sealed = await listCursorSealer?.open(raw, listCursorBinding(ctx));
    return sealed ? toBoundListCursor(sealed.updatedAt, sealed.fileId) : null;
  }

  /**
   * A sealed or tuple cursor resumes at its keyset position. A bare file ID
   * resumes only at an exact match the caller may list.
   */
  async function resolveListCursor(
    raw: string | undefined,
    ctx: FileProviderContext,
    grants: ListGrants | null,
  ): Promise<ListCursor | null> {
    if (!raw) return null;
    if (isSealedListCursor(raw)) return openSealedCursor(raw, ctx);
    const tuple = tryParseCursor(raw);
    if (tuple) return toBoundListCursor(tuple.updatedAt, tuple.fileId);
    if (!isCursorFileId(raw)) return null;
    const anchor = await findListAnchor(raw);
    if (!anchor) return null;
    if (!isListedByBuiltInRules(anchor, ctx)) {
      // Without the request's grant lookup (related paging), read the anchor's grants.
      const granted = grants
        ? await confirmListGrant(ctx, grants, anchor)
        : !isAnonymousContext(ctx) && (await readListGrants(ctx, [anchor.fileId])).has(anchor.fileId);
      if (!granted) return null;
    }
    return toBoundListCursor(anchor.updatedAt, anchor.fileId);
  }

  async function pageAfterRejectedRow(files: FileRecord[], rejected: CursorTuple, ctx: FileProviderContext) {
    const lastListed = files[files.length - 1];
    const nextCursor = listCursorSealer
      ? await listCursorSealer.seal(rejected, listCursorBinding(ctx))
      : lastListed && encodeCursor(positionOf(lastListed));
    return { files, nextCursor };
  }

  /**
   * The key of the head the store lists first among `heads`, distinct stream
   * heads none of which every store lists after another, or the keys of the
   * heads the store no longer has as read. Per `LIST_GRANT_CHUNK` heads (then
   * once more among the chunks' first heads): one `fileId in (…)` query in
   * list order (`updatedAt` descending, then file ID) that selects only those
   * two columns and returns every head still there. Order and presence so
   * come from one read: a head it doesn't return with the `updatedAt` it was
   * read with is gone (deleted, or updated and so listed newer), and the
   * caller drops it and reads its stream on, because such a head must not
   * decide the order (rows after it in its stream may sort before the others).
   * Every stream reads and resumes its rows in the store's order, so merging
   * in that order keeps each stream's keyset right under any collation.
   */
  async function storeFirstHead(heads: CursorTuple[]): Promise<{ first: string } | { gone: string[] }> {
    let pool = heads;
    while (pool.length > 1) {
      const firsts: CursorTuple[] = [];
      for (let i = 0; i < pool.length; i += LIST_GRANT_CHUNK) {
        const chunk = pool.slice(i, i + LIST_GRANT_CHUNK);
        if (chunk.length === 1) {
          firsts.push(chunk[0]);
          continue;
        }
        const keys = new Set(chunk.map(listHeadKey));
        const fileIds = [...new Set(chunk.map((head) => head.fileId))];
        let present: CursorTuple[];
        // A store comparing file IDs case-insensitively may also return other
        // rows; they can push a head past the limit, so read on until a read
        // isn't cut off before calling a missing head gone.
        for (let rows = fileIds.length; ; rows *= 2) {
          const read = await db.findMany<CursorTuple>({
            model: 'files',
            where: [{ field: 'fileId', operator: 'in', value: fileIds }],
            select: ['fileId', 'updatedAt'],
            orderBy: [
              { field: 'updatedAt', direction: 'desc' },
              { field: 'fileId', direction: 'asc' },
            ],
            limit: rows,
            namespace,
          });
          present = read.filter((row) => keys.has(listHeadKey(row)));
          if (present.length === keys.size || read.length < rows) break;
        }
        const kept = new Set(present.map(listHeadKey));
        const gone = chunk.map(listHeadKey).filter((key) => !kept.has(key));
        if (gone.length > 0) return { gone };
        // Every head was there when this one read ordered them.
        firsts.push(present[0]);
      }
      pool = firsts;
    }
    return { first: listHeadKey(pool[0]) };
  }

  /**
   * The stream whose head lists first: the newest `updatedAt`, then the
   * store's file-ID order among the heads tied on it. Heads whose order every
   * store agrees on (`listsBeforeInEveryStore`) are ordered here; the rest
   * (ties, and values of one second in different forms) are settled in one
   * query (per `LIST_GRANT_CHUNK` heads) per merge step. Null when such heads
   * are gone since they were read: they are dropped from their streams and
   * the caller reads those streams on before picking again.
   */
  async function firstInListOrder(streams: ListStream[]): Promise<ListStream | null> {
    // The newest second among the heads, then the newest value of each shape
    // in it: no head lists before those in any store.
    let newestSecond: string | undefined;
    for (const stream of streams) {
      const second = isoSecond(stream.buffer[0].updatedAt);
      if (second !== undefined && (newestSecond === undefined || second > newestSecond)) newestSecond = second;
    }
    const newestOfShape = new Map<string, string>();
    for (const stream of streams) {
      const updatedAt = stream.buffer[0].updatedAt;
      const second = isoSecond(updatedAt);
      if (second !== undefined && second !== newestSecond) continue;
      const shape = digitShape(updatedAt);
      const newest = newestOfShape.get(shape);
      if (newest === undefined || updatedAt > newest) newestOfShape.set(shape, updatedAt);
    }
    const newest = new Set(newestOfShape.values());
    const leading = streams.filter((stream) => newest.has(stream.buffer[0].updatedAt));
    const heads = new Map(leading.map((stream) => [listHeadKey(stream.buffer[0]), positionOf(stream.buffer[0])]));
    if (heads.size === 1) return leading[0];
    const order = await storeFirstHead([...heads.values()]);
    if ('gone' in order) {
      const gone = new Set(order.gone);
      for (const stream of leading) {
        if (gone.has(listHeadKey(stream.buffer[0]))) stream.buffer.shift();
      }
      return null;
    }
    return leading.find((stream) => listHeadKey(stream.buffer[0]) === order.first) ?? leading[0];
  }

  /**
   * One page of the built-in rules: a merge of one stream per rule in list
   * order. The public, shared and own rules read a page (`limit + 1` rows) at
   * a time; a caller may hold many grants, so each grant chunk's stream reads
   * two rows first and twice as many each time its rows run out (never more
   * than the page still needs). A request so reads about a page per rule plus
   * two rows per grant chunk, and settles ties between rules (and values of
   * one second stored in different forms) in one read per listed row (per
   * `LIST_GRANT_CHUNK` heads). Rows the store matched but the rules don't
   * (a store whose comparison is looser than FileFn's, such as a
   * case-insensitive collation) are skipped and the merge reads on. At the
   * `listScanLimit`-th rejected row the page ends. A key lets the caller
   * resume past the rejected row. Without a key the cursor can only resume
   * from a file returned on this page. If the page is empty, it ends paging.
   * Grants are confirmed after the file read. A row whose grant is gone
   * counts toward the same rejected-row limit.
   */
  async function listBuiltIn(
    ctx: FileProviderContext,
    grants: ListGrants,
    cursor: ListCursor | null,
    limit: number,
  ): Promise<{ files: FileRecord[]; nextCursor?: string }> {
    const pageRows = limit + 1;
    const streams = builtInListFilters(ctx, grants.named).map((rule) => ({
      stream: listStream(rule.where, cursor),
      batch: rule.grant ? Math.min(2, pageRows) : pageRows,
    }));
    const byGrant = (file: FileRecord) => !isListedByBuiltInRules(file, ctx);
    let files: FileRecord[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    let stop: FileRecord | undefined;
    for (;;) {
      while (files.length <= limit && !stop) {
        const live: ListStream[] = [];
        for (const entry of streams) {
          const { stream } = entry;
          if (stream.buffer.length === 0 && !stream.done) {
            do {
              await readListBatch(stream, entry.batch);
            } while (stream.buffer.length === 0 && !stream.done);
            entry.batch = Math.max(2, Math.min(entry.batch * 2, pageRows - files.length));
          }
          if (stream.buffer.length > 0) live.push(stream);
        }
        if (live.length === 0) break;
        const next = await firstInListOrder(live);
        if (!next) continue;
        const file = next.buffer.shift()!;
        if (seen.has(file.fileId)) continue;
        seen.add(file.fileId);
        if (!byGrant(file) || grants.named.has(file.fileId)) {
          files.push(file);
        } else if (++skipped >= listScanLimit) {
          // Every stream holds only rows after `file` now, so all resume there.
          stop = file;
        }
      }
      const revoked = await revokedListGrants(ctx, grants, files, byGrant);
      if (revoked.size === 0) break;
      const kept: FileRecord[] = [];
      for (const file of files) {
        if (!revoked.has(file)) {
          kept.push(file);
        } else if (++skipped >= listScanLimit) {
          return pageAfterRejectedRow(kept, positionOf(file), ctx);
        }
      }
      files = kept;
    }
    if (stop) return pageAfterRejectedRow(files, positionOf(stop), ctx);
    return listPage(files, limit);
  }


  /** Whether an adapter refused `findRelatedPage` before reading: no such method for the store, or no declared indexes for it. */
  function refusesRelatedPaging(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false;
    // The adapter also validates the request against its own schema before
    // reading: a schema without FileFn's `files` or `filePermissions` model or
    // relation is a `TypeError` naming `findRelatedPage`.
    return (error as { code?: unknown }).code === 'ADAPTER_OPERATION_NOT_SUPPORTED'
      || (error instanceof TypeError && error.message.startsWith('findRelatedPage:'));
  }

  /**
   * The built-in read rules as one related-page filter: the files matching a
   * primary group (public and, with a tenant, shared files of the caller's
   * tenant, and the caller's own files in it), or having a read grant held by
   * the caller, directly or through their tenant. The store does not judge
   * `expiresAt` (a stored text, in forms a text comparison orders wrongly):
   * `confirmRelatedGrants` applies `isGrantExpired` to the granted rows it
   * returns. A guest has no grants.
   */
  function relatedPageFilter(
    ctx: FileProviderContext,
  ): { primary: RelatedPageFilter; related?: { model: string; field: string; foreignField: string; where: RelatedPageFilter } } {
    const tenant = { field: 'tenantId', operator: 'eq', value: ctx.tenantId || null } as const;
    const primary: Array<Array<{ field: string; operator: 'eq'; value: string | null }>> = [
      [tenant, { field: 'visibility', operator: 'eq', value: 'public' }],
    ];
    if (isAnonymousContext(ctx)) return { primary };
    if (ctx.tenantId) primary.push([tenant, { field: 'visibility', operator: 'eq', value: 'shared' }]);
    primary.push([{ field: 'ownerId', operator: 'eq', value: ctx.principalId ?? null }, tenant]);
    const holders = [{ field: 'userId', value: ctx.principalId as string }];
    if (ctx.tenantId) holders.push({ field: 'tenantId', value: ctx.tenantId });
    const where = holders.map((holder) => [
      { field: holder.field, operator: 'eq', value: holder.value },
      { field: 'canRead', operator: 'eq', value: true },
    ] as const);
    return { primary, related: { model: 'filePermissions', field: 'fileId', foreignField: 'fileId', where } };
  }

  /** The IDs among the granted-only `rows` whose grants, read now, let the caller read them. */
  async function confirmRelatedGrants(ctx: FileProviderContext, rows: FileRecord[]): Promise<Set<string>> {
    const confirmed = new Set<string>();
    // A guest lists no granted file, whatever a loose store match returned.
    if (isAnonymousContext(ctx)) return confirmed;
    const ids = [...new Set(rows.filter((file) => !isListedByBuiltInRules(file, ctx)).map((file) => file.fileId))];
    for (let i = 0; i < ids.length; i += LIST_GRANT_CHUNK) {
      for (const id of await readListGrants(ctx, ids.slice(i, i + LIST_GRANT_CHUNK))) confirmed.add(id);
    }
    return confirmed;
  }

  /**
   * One page of the built-in rules from the store's related-page read
   * (`@superfunctions/db` 0.4.3): the store selects the rows the rules allow,
   * through the caller's grants, in list order after the cursor, a bounded
   * slice at a time, so a request's work follows the page and not the size of
   * the store or the number of the caller's grants. A read may end short with
   * a position to resume from; reads go on until the page is full, the store
   * has no more, or `listScanLimit` rows have been looked at, when the page
   * is left to the portable reads. Undefined also when the adapter does not serve the read (no method, or no
   * declared FileFn models and indexes); the caller then uses the portable reads.
   */
  async function listByRelatedPage(
    ctx: FileProviderContext,
    cursor: ListCursor | null,
    limit: number,
  ): Promise<{ files: FileRecord[]; nextCursor?: string } | undefined> {
    const { primary, related } = relatedPageFilter(ctx);
    const files: FileRecord[] = [];
    let after: readonly string[] | undefined = cursor ? [cursor.updatedAt, cursor.fileId] : undefined;
    let looked = 0;
    for (let first = true; ; first = false) {
      const want = limit - files.length;
      let page;
      try {
        page = await db.findRelatedPage!<FileRecord>({
          model: 'files',
          namespace,
          primary,
          related,
          orderBy: [
            { field: 'updatedAt', direction: 'desc' },
            { field: 'fileId', direction: 'asc' },
          ],
          after,
          limit: want,
        });
      } catch (error) {
        if (first && refusesRelatedPaging(error)) return undefined;
        throw error;
      }
      // The store looks at up to ten positions per row asked for.
      looked += want * 10;
      const confirmed = await confirmRelatedGrants(ctx, page.rows);
      for (const file of page.rows) {
        if (isListedByBuiltInRules(file, ctx) || confirmed.has(file.fileId)) files.push(file);
      }
      if (!page.next) return { files };
      if (files.length >= limit) {
        return { files, nextCursor: encodeCursor(positionOf(files[limit - 1])) };
      }
      const [updatedAt, fileId] = page.next.map(String);
      // The store walks the whole store's order, so rows of others use up the
      // budget. A page it can't fill within it is left to the portable reads,
      // which seek the caller's rows: no request ends short, or empty, because
      // of rows the caller has no part in.
      if (looked >= listScanLimit) return undefined;
      after = [updatedAt, fileId];
    }
  }

  /**
   * Where a list request with an `authorizer` resumes, and how much of its
   * scan budget finding that out used. FileFn issues only sealed cursors here.
   * A bare file ID or a tuple, as earlier versions issued, resumes only at the
   * file it names, when that file still has the tuple's `updatedAt` and the
   * caller may read it. Looking the file up uses one of the budget whatever
   * the outcome, so a missing file and one the caller can't read give the same
   * page.
   */
  async function resolveAuthorizedCursor(
    raw: string | undefined,
    ctx: FileProviderContext,
  ): Promise<{ cursor: ListCursor | null; used: number }> {
    if (!raw) return { cursor: null, used: 0 };
    if (isSealedListCursor(raw)) return { cursor: await openSealedCursor(raw, ctx), used: 0 };
    const tuple = tryParseCursor(raw);
    const fileId = tuple?.fileId ?? raw;
    if (!isCursorFileId(fileId)) return { cursor: null, used: 0 };
    const anchor = await findListAnchor(fileId);
    const readable = anchor !== null
      && (!tuple || tuple.updatedAt === anchor.updatedAt)
      && (await authorizer.canRead(withoutFileGeneration(anchor), ctx) || (await readListGrants(ctx, [fileId])).has(fileId));
    return { cursor: readable ? toBoundListCursor(anchor.updatedAt, anchor.fileId) : null, used: 1 };
  }

  /**
   * One page of the files the host's authorizer, or a read grant, lets the
   * caller read. It walks the store in list order from the cursor and asks
   * the authorizer about at most `listScanLimit` files, a legacy cursor's
   * file included. Grants are read after the rows they are checked against,
   * so a grant to a deleted file never lists another created under its ID.
   * The page ends when it is full and one more readable file is known to
   * follow, at the end of the store, or when the budget is used. Its cursor
   * seals the last position passed, whether or not the caller may read that
   * file, so the next request goes on after it without reading it again.
   */
  async function listWithAuthorizer(
    ctx: FileProviderContext,
    sealer: ListCursorSealer,
    raw: string | undefined,
    limit: number,
  ): Promise<{ files: FileRecord[]; nextCursor?: string }> {
    const { cursor, used } = await resolveAuthorizedCursor(raw, ctx);
    const stream = listStream([], cursor);
    const files: FileRecord[] = [];
    let budget = listScanLimit - used;
    let passed: CursorTuple = cursor ?? LIST_START;
    let batchSize = Math.min(limit + 1, LIST_GRANT_CHUNK);
    let batchIds: string[] = [];
    let granted: Set<string> | undefined;
    for (;;) {
      while (stream.buffer.length === 0 && !stream.done) {
        // One row past the budget tells whether the store ends there.
        await readListBatch(stream, Math.min(batchSize, budget + 1));
        batchSize = Math.min(batchSize * 2, LIST_GRANT_CHUNK);
        batchIds = stream.buffer.map((file) => file.fileId);
        granted = undefined;
      }
      const file = stream.buffer.shift();
      if (!file) return { files };
      if (budget > 0) {
        budget -= 1;
        const readable = await authorizer.canRead(withoutFileGeneration(file), ctx)
          || (granted ??= await readListGrants(ctx, batchIds)).has(file.fileId);
        if (!readable || files.length < limit) {
          if (readable) files.push(file);
          passed = positionOf(file);
          continue;
        }
      }
      return { files, nextCursor: await sealer.seal(passed, listCursorBinding(ctx)) };
    }
  }

  function listPage(files: FileRecord[], limit: number): { files: FileRecord[]; nextCursor?: string } {
    const page = files.slice(0, limit);
    const last = page[page.length - 1];
    return {
      files: page,
      nextCursor: files.length > limit && last ? encodeCursor(positionOf(last)) : undefined,
    };
  }

  /**
   * Deletes one stored object a file deletion recorded (see
   * `recordFileDeletionObject`) and then its record. An object storage
   * reports missing counts as deleted. A failed delete is logged and keeps the
   * record, the object's only locator (see `recordFileDeletionObject`). Never
   * throws: the file is already gone, so a retried call would not find it.
   */
  async function deleteRecordedObject(ref: string, recordId: string, fileId: string, of: 'version' | 'artifact'): Promise<void> {
    const object = parseStorageRef(ref);
    try {
      await storage.deleteObject(object);
    } catch (error) {
      if (!isObjectAlreadyDeleted(error, object.key)) {
        // A failing logger must not fail the deletion: its rows are already gone.
        try {
          const sent: unknown = logger?.warn('deleted file object not deleted; it stays recorded', {
            fileId,
            object: of,
            error: error instanceof Error ? error.message : String(error),
          });
          if (sent && typeof (sent as PromiseLike<unknown>).then === 'function') {
            (sent as PromiseLike<unknown>).then(undefined, () => {});
          }
        } catch {
          // Ignored, as above.
        }
        return;
      }
    }
    try {
      await db.delete({
        model: 'fileArtifacts',
        where: [{ field: 'artifactId', operator: 'eq', value: recordId }],
        namespace,
      });
    } catch {
      // The object is gone; a record left behind names nothing stored.
    }
  }

  /** Deletes one stored object best effort; the object a client artifact row named stays recorded either way. */
  async function deleteClientObject(ref: string): Promise<void> {
    try {
      await storage.deleteObject(parseStorageRef(ref));
    } catch {
      // Best effort: the client artifact's record stays until a confirmed delete.
    }
  }

  /** The file as stored, when the principal may read it. */
  async function readFile(
    fileId: string,
    ctx: FileProviderContext,
    options?: { requireExactId: boolean },
  ): Promise<FileRecord> {
    const file = await db.findOne<FileRecord>({
      model: 'files',
      where: [{ field: 'fileId', operator: 'eq', value: fileId }],
      namespace,
    });

    // Database equality can be looser than the ID binding used for downloads.
    if (!file || (options?.requireExactId && file.fileId !== fileId)) {
      throw errors.notFound('File');
    }

    const readableGrantFileIds = await getReadableGrantFileIds(ctx);
    const canRead = await canReadFile(file, ctx, readableGrantFileIds);
    if (!canRead) {
      throw errors.forbidden();
    }

    return noteFile(file);
  }

  async function getVersionChecked(file: FileRecord, versionId: string): Promise<StoredFileVersionRecord> {
    const version = await findFileVersion<StoredFileVersionRecord>(db, namespace, file, versionId);
    if (!version) {
      throw errors.notFound('Version');
    }
    return version;
  }

  function readFileForDownload(fileId: string, ctx: FileProviderContext) {
    return readFile(fileId, ctx, { requireExactId: true });
  }

  async function readVersionForDownload(fileId: string, versionId: string | undefined, ctx: FileProviderContext) {
    const file = await readFileForDownload(fileId, ctx);
    const targetVersionId = versionId === undefined ? file.currentVersionId : versionId;
    if (!targetVersionId) throw errors.notFound('Version');
    const version = await getVersionChecked(file, targetVersionId);
    if (version.versionId !== targetVersionId || !version.storageKey) throw errors.notFound('Version');
    return { file, version };
  }

  /** Authorizes a download and resolves its version before opening any bytes. */
  async function prepareDownloadStream(fileId: string, versionId: string | undefined, ctx: FileProviderContext) {
    const { file, version } = await readVersionForDownload(fileId, versionId, ctx);
    const storageTarget = requireVersionStorageTarget(storage, version, policies?.get(file.policy), logger);

    // Without a recorded target, a policy change can point this version at another object, so its checksum
    // cannot validate the bytes.
    const checksum = version.storageTarget ? version.checksumSha256Base64 : null;
    return {
      fileId: file.fileId,
      versionId: version.versionId,
      contentType: version.mimeType,
      size: version.size,
      fileName: file.name,
      etag: checksum && /^[A-Za-z0-9+/]{43}=$/.test(checksum) ? `"sha256-${checksum}"` : '',
      openStream(range?: { start: number; endInclusive: number }): Promise<ReadableStream> {
        if (!storage.openDownloadStream || getStorageCapabilities(storage, storageTarget).proxyStreamingDownload === false) {
          throw new Error('Storage adapter does not support streaming');
        }
        const input = { key: version.storageKey, target: storageTarget };
        return storage.openDownloadStream(range ? { ...input, range } : input);
      },
    };
  }

  async function getArtifactDownloadUrl(
    file: Pick<FileRecord, 'policy' | 'fileId'>,
    artifact: FileArtifactRecord,
  ): Promise<{ url: string; headers?: Record<string, string> }> {
    // The target the artifact was published to; the file's current policy only for a row that recorded none.
    const artifactStorageTarget = recordedStorageTarget(artifact) ?? resolveArtifactStorageTarget(policies?.get(file.policy) ?? {});
    if (getStorageCapabilities(storage, artifactStorageTarget).signedDownloadUrls && storage.signDownloadUrl) {
      const result = await storage.signDownloadUrl({
        key: artifact.storageKey,
        target: artifactStorageTarget,
        expiresInSeconds: signedUrlTtlSeconds,
        ...signedDownloadConstraints(artifact.mimeType),
      });
      return { url: result.url, headers: result.headers };
    }

    return { url: `/proxy/files/${file.fileId}/artifacts/${artifact.artifactId}/download` };
  }

  function createPlaceholderDescriptor(input: {
    fileId: string;
    versionId: string;
    intent: RenderIntent;
    state: 'processing' | 'unsupported';
    mimeType: string;
    name: string;
    size: number;
    placeholderKind: RenderPlaceholderKind;
    warnings?: string[];
  }): RenderDescriptor {
    return {
      fileId: input.fileId,
      versionId: input.versionId,
      intent: input.intent,
      state: input.state,
      mimeType: input.mimeType,
      name: input.name,
      size: input.size,
      source: {
        mode: 'placeholder',
        placeholderKind: input.placeholderKind,
      },
      warnings: input.warnings,
    };
  }

  const importObject = createImportObject({
    db, storage, policies, quota, logger, namespace, databaseIdentity: config.databaseIdentity,
  });

  const files = {
    /**
     * Registers an object already in storage as a new file and version without
     * copying it, after a HEAD confirms it exists with the given size. A trusted
     * server-side API (no route, no authorization context): the caller decides
     * the owner. Idempotent per object; see `ImportObjectInput`.
     */
    importObject,

    async getFile(fileId: string, ctx: FileProviderContext, versionId?: string): Promise<FileReadResult> {
      const file = await readFile(fileId, ctx);

      if (!versionId) {
        return withoutFileGeneration(file);
      }

      const version = await getVersionChecked(file, versionId);

      return {
        ...withoutFileGeneration(file),
        currentVersionId: version.versionId,
        mimeType: version.mimeType,
        size: version.size,
        versionId: version.versionId,
        versionCreatedAt: version.createdAt,
        checksumSha256Base64: version.checksumSha256Base64,
        storageKey: version.storageKey,
      };
    },

    async listFiles(ctx: FileProviderContext, options: { cursor?: string; limit?: number } = {}): Promise<{
      files: FileRecord[];
      nextCursor?: string;
    }> {
      const requested = typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : 20;
      const limit = Math.min(100, Math.max(1, requested));
      const publicPage = ({ files, nextCursor }: { files: FileRecord[]; nextCursor?: string }) => ({
        files: files.map((file) => withoutFileGeneration(noteFile(file))),
        ...(nextCursor !== undefined && { nextCursor }),
      });
      if (!usesBuiltInReadRules) {
        // The guard above leaves no service with an authorizer and no sealer.
        return publicPage(await listWithAuthorizer(ctx, listCursorSealer!, options.cursor, limit));
      }
      if (typeof db.findRelatedPage === 'function') {
        const related = await listByRelatedPage(ctx, await resolveListCursor(options.cursor, ctx, null), limit);
        if (related) return publicPage(related);
      }
      // The built-in rules list no granted file to a guest.
      const grants = listGrants(isAnonymousContext(ctx) ? new Set<string>() : await getReadableGrantFileIds(ctx));
      // The store selects what the built-in rules allow, a page per rule.
      const cursor = await resolveListCursor(options.cursor, ctx, grants);
      return publicPage(await listBuiltIn(ctx, grants, cursor, limit));
    },

    async getDownloadUrl(fileId: string, versionId: string | undefined, ctx: FileProviderContext): Promise<{
      url: string;
      headers?: Record<string, string>;
    }> {
      const file = await readFile(fileId, ctx);
      const targetVersionId = versionId || file.currentVersionId;
      const version = await getVersionChecked(file, targetVersionId);
      const storageTarget = requireVersionStorageTarget(storage, version, policies?.get(file.policy), logger);

      if (getStorageCapabilities(storage, storageTarget).signedDownloadUrls && storage.signDownloadUrl) {
        const result = await storage.signDownloadUrl({
          key: version.storageKey,
          target: storageTarget,
          expiresInSeconds: signedUrlTtlSeconds,
          ...signedDownloadConstraints(version.mimeType),
        });
        return { url: result.url, headers: result.headers };
      }

      const proxyUrl = versionId
        ? `/proxy/files/${fileId}/versions/${versionId}/download`
        : `/proxy/files/${fileId}/download`;

      return { url: proxyUrl };
    },

    async getDownloadStream(fileId: string, versionId: string | undefined, ctx: FileProviderContext): Promise<{
      stream: ReadableStream;
      contentType: string;
      size: number;
      fileName: string;
    }> {
      const { openStream, size, contentType, fileName } = await prepareDownloadStream(fileId, versionId, ctx);
      return { stream: await openStream(), contentType, size, fileName };
    },

    prepareDownloadStream,

    async getRenderDescriptor(
      fileId: string,
      options: { intent: RenderIntent; versionId?: string },
      ctx: FileProviderContext,
    ): Promise<RenderDescriptor> {
      const file = await readFile(fileId, ctx);
      const versionId = options.versionId || file.currentVersionId;
      const version = await getVersionChecked(file, versionId);
      const artifacts = await db.findMany<FileArtifactRecord>({
        model: 'fileArtifacts',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'versionId', operator: 'eq', value: versionId },
        ],
        namespace,
      });

      // Thumbnails and previews must render in the browser: only inline-safe
      // raster artifacts qualify, whatever their kind says.
      // A guest (no principal, or the shared 'anonymous' one) reads artifacts
      // of public files only, as the artifact routes do, so a descriptor never
      // names an artifact URL its proxy would refuse.
      const guestOnPrivate = (!ctx.principalId || ctx.principalId === 'anonymous') && file.visibility !== 'public';
      const previewArtifacts = (guestOnPrivate ? [] : artifacts).filter(
        (artifact) => hasSameGeneration(artifact, version)
          && contentTypeEssence(artifact.mimeType).startsWith('image/')
          && isInlineSafeContentType(artifact.mimeType),
      );

      const originalDescriptor = async (): Promise<RenderDescriptor> => {
        const original = await this.getDownloadUrl(fileId, versionId, ctx);
        return {
          fileId,
          versionId,
          intent: options.intent,
          state: 'ready',
          mimeType: version.mimeType,
          name: file.name,
          size: version.size,
          source: {
            mode: 'original',
            url: original.url,
            headers: original.headers,
          },
        };
      };

      const artifactDescriptor = async (artifact: FileArtifactRecord): Promise<RenderDescriptor> => {
        const resolved = await getArtifactDownloadUrl(file, artifact);
        return {
          fileId,
          versionId,
          intent: options.intent,
          state: 'ready',
          mimeType: artifact.mimeType,
          name: file.name,
          size: artifact.size ?? version.size,
          source: {
            mode: 'artifact',
            artifactId: artifact.artifactId,
            artifactKind: artifact.kind,
            url: resolved.url,
            headers: resolved.headers,
          },
        };
      };

      if (options.intent === 'download') {
        return originalDescriptor();
      }

      // An SVG is uploader markup that can run script and is served only as an
      // attachment, so it renders from its raster artifacts, never from the original.
      const isSvg = contentTypeEssence(version.mimeType) === SVG_MIME_TYPE;
      if (options.intent === 'full') {
        const artifact = isSvg ? selectArtifactByKind(previewArtifacts, SVG_RENDER_KINDS.full) : null;
        return artifact ? artifactDescriptor(artifact) : originalDescriptor();
      }

      const placeholder = (
        state: 'unsupported' | 'processing',
        placeholderKind: RenderPlaceholderKind,
        warnings?: string[],
      ): RenderDescriptor =>
        createPlaceholderDescriptor({
          fileId,
          versionId,
          intent: options.intent,
          state,
          mimeType: version.mimeType,
          name: file.name,
          size: version.size,
          placeholderKind,
          ...(warnings ? { warnings } : {}),
        });
      // An image: its preview artifact, else the original when it renders
      // inline; SVG and other images served only as downloads get no preview.
      const imagePreview = (kinds: readonly string[], unsupportedKind: 'generic-file' | 'unsupported-preview') => {
        const artifact = selectArtifactByKind(previewArtifacts, kinds);
        if (artifact) return artifactDescriptor(artifact);
        if (isInlineSafeContentType(version.mimeType)) return originalDescriptor();
        return placeholder('unsupported', unsupportedKind);
      };
      const pdfPreview = (kinds: string[]) => {
        const artifact = selectArtifactByKind(previewArtifacts, kinds);
        if (artifact) return artifactDescriptor(artifact);
        // A guest is never shown a private file's preview: not "processing",
        // which a UI would poll forever.
        if (guestOnPrivate) return placeholder('unsupported', 'generic-file');
        return placeholder('processing', 'pdf-processing', ['PDF preview artifact is not available yet.']);
      };

      if (isSvg) {
        return options.intent === 'thumbnail'
          ? imagePreview(SVG_RENDER_KINDS.thumbnail, 'generic-file')
          : imagePreview(SVG_RENDER_KINDS.preview, 'unsupported-preview');
      }

      if (options.intent === 'thumbnail') {
        if (isImageMimeType(version.mimeType)) return imagePreview(['thumbnail-small', 'thumbnail-medium'], 'generic-file');
        if (isPdfMimeType(version.mimeType)) return pdfPreview(['pdf-preview-page-1-small', 'pdf-preview-page-1-medium']);
        return placeholder('unsupported', 'generic-file');
      }

      if (isImageMimeType(version.mimeType)) return imagePreview(['thumbnail-large'], 'unsupported-preview');
      if (isPdfMimeType(version.mimeType)) return pdfPreview(['pdf-preview-page-1-large', 'pdf-preview-page-1-medium']);

      // Only media the browser may play from the original (it is otherwise
      // served as a download).
      if (isMediaPreviewMimeType(version.mimeType) && isInlineSafeContentType(version.mimeType)) {
        return originalDescriptor();
      }

      return placeholder('unsupported', 'unsupported-preview');
    },

    async deleteFile(fileId: string, ctx: FileProviderContext): Promise<void> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      if (!file) {
        throw errors.notFound('File');
      }

      const canDelete = await authorizer.canDelete(withoutFileGeneration(file), ctx);
      if (!canDelete) {
        throw errors.forbidden();
      }

      const filePolicy = policies?.get(file.policy);
      const checkTargets = (rows: Array<Pick<StoredFileVersionRecord, 'versionId' | 'storageTarget'>>) => {
        for (const row of rows) requireVersionStorageTarget(storage, row, filePolicy, logger);
      };

      // A refused session may still have objects to delete; its row is that
      // record, so refused sessions are left to the expiry sweep, which finishes
      // the cleanup. A session a completion holds ('completing') or is
      // publishing may be writing the file and its versions: the delete waits
      // for it (409, retryable) and never touches it. Every other open session
      // is ended (aborted) first, with a write conditional on the status read
      // here, so one a completion claims meanwhile is never torn down: the
      // delete then gets 409 too.
      const openSessionsWhere: WhereClause[] = [
        { field: 'fileId', operator: 'eq', value: fileId },
        { field: 'status', operator: 'ne', value: 'completed' },
        { field: 'status', operator: 'ne', value: 'refused' },
        { field: 'status', operator: 'ne', value: 'completing' },
        { field: 'status', operator: 'ne', value: 'publishing' },
      ];
      const unfinishedSessions = await db.findMany<UploadSessionRecord>({
        model: 'uploadSessions',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'status', operator: 'ne', value: 'completed' },
        ],
        namespace,
      });
      // Every recorded target must be configured before anything changes. Read
      // after the sessions, so it also sees the version of an upload that had
      // finished by then, and answered before a conflict with a running one.
      checkTargets(await db.findMany<StoredFileVersionRecord>({
        model: 'fileVersions',
        where: [
          { field: 'storageTarget', operator: 'ne', value: null },
          { field: 'fileId', operator: 'eq', value: fileId },
        ],
        select: ['versionId', 'storageTarget'],
        namespace,
      }));
      if (unfinishedSessions.some((session) => session.status === 'completing' || session.status === 'publishing')) {
        throw errors.uploadCompletionInProgress();
      }
      const pendingSessions: UploadSessionRecord[] = [];
      const refusedVersionIds = new Set<string>();
      for (const session of unfinishedSessions) {
        if (session.status === 'refused') {
          if (session.completionVersionId) refusedVersionIds.add(session.completionVersionId);
          continue;
        }
        const sessionWhere: WhereClause[] = [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }];
        let ended: UploadSessionRecord | undefined;
        try {
          ended = await db.update<UploadSessionRecord>({
            model: 'uploadSessions',
            where: [...sessionWhere, { field: 'status', operator: 'eq', value: session.status }],
            data: { status: 'aborted' },
            namespace,
          });
        } catch {
          ended = undefined;
        }
        if (!ended) {
          const current = await db.findOne<UploadSessionRecord>({ model: 'uploadSessions', where: sessionWhere, namespace });
          if (!current) continue;
          if (current.status === 'refused') {
            if (current.completionVersionId) refusedVersionIds.add(current.completionVersionId);
            continue;
          }
          if (current.status !== 'aborted') throw errors.uploadCompletionInProgress();
          ended = current;
        }
        pendingSessions.push(ended);
      }

      // A completion call of a completed session may still be finishing its
      // publication (it overlapped the call that completed it) and create a
      // files or version row this delete removes. Each such call checks this
      // mark after creating a row, and removes the row again. Right before the
      // file row is deleted (below, after every other step of the delete), the
      // claim records the session for the expiry sweep, which removes a row
      // such a call left; a retry after a failed delete records every session
      // an earlier attempt marked too.
      const completedSessions = await db.findMany<UploadSessionRecord>({
        model: 'uploadSessions',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'status', operator: 'eq', value: 'completed' },
        ],
        namespace,
      });
      const markPublication = async (uploadSessionId: string, final: boolean) => {
        const query = {
          model: 'uploadSessions', namespace,
          where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
        };
        for (let attempt = 0; ; attempt++) {
          const current = await db.findOne<UploadSessionRecord>(query);
          const publication = current?.completionPublication;
          if (current?.status !== 'completed' || !publication || publication.fileDeletedAt || (!final && publication.fileDeleted)) return;
          // Read back even after the last miss. Another delete may have
          // marked the row, or the adapter may have lost its readback after
          // changing the claim itself.
          if (attempt === COMPLETED_PUBLICATION_UPDATE_ATTEMPTS) {
            throw new Error('Completed publication changed during file deletion');
          }
          try {
            const updated = await db.update({
              ...query,
              where: completedPublicationWhere(current),
              data: final ? {
                completionClaim: FILE_DELETED_CLAIM,
                completionPublication: { ...publication, fileDeleted: true, fileDeletedAt: new Date().toISOString() },
              } : { completionPublication: { ...publication, fileDeleted: true } },
            });
            if (updated) return;
          } catch (error) {
            const { code, name } = (error as { code?: unknown; name?: unknown } | null) ?? {};
            if (code !== AdapterErrorCode.NOT_FOUND && name !== 'NotFoundError') throw error;
          }
        }
      };
      const markedSessions: string[] = [];
      for (const session of completedSessions) {
        const publication = session.completionPublication;
        if (!publication || publication.fileDeletedAt) continue;
        markedSessions.push(session.uploadSessionId);
        if (!publication.fileDeleted) await markPublication(session.uploadSessionId, false);
      }

      // Read only now: no completion can publish a version of the file any
      // more (none is completing or publishing, and every open session ended).
      const versions = await db.findMany<StoredFileVersionRecord>({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });
      checkTargets(versions);

      // The expiry sweep finishes the storage cleanup of a session whose
      // multipart upload storage has not confirmed aborted (see the sweep), or
      // whose failed completion may have left a finalized object or proxy
      // stitch no version names. Such a session keeps its row, ended as aborted
      // and detached from the file (so the delete below and a retried delete
      // leave it), as the sweep's record.
      for (const session of pendingSessions) {
        const knownPolicy = policies?.get(session.policy);
        const sessionStorageTarget = resolveStorageTarget(knownPolicy ?? {});
        let released = true;
        // A legacy upload whose policy is missing from the registry is not
        // aborted. A service built without a registry tries the default target,
        // but only the saved target or the session's policy tells which target
        // to trust when it answers that the upload does not exist.
        if (session.storageUploadId && storage.abortMultipartUpload && session.uploadtarget == null && policies && !knownPolicy) {
          released = false;
        } else if (session.storageUploadId && storage.abortMultipartUpload) {
          try {
            await storage.abortMultipartUpload({
              key: session.storageKey,
              target: session.uploadtarget ?? sessionStorageTarget,
              uploadId: session.storageUploadId,
            });
          } catch (error) {
            released = (session.uploadtarget != null || knownPolicy !== undefined) && isUploadAbsent(error, session.storageUploadId);
          }
        }
        // Without its policy, a proxy upload's part objects have no known target.
        const partsUnplaced = session.uploadMode === 'proxy' && !!policies && !knownPolicy;
        const keepForSweep = !released || partsUnplaced ||
          (session.uploadMode === 'proxy' ? !!session.completionClaim : !!session.completionVersionId);
        if (keepForSweep) {
          await db.updateMany({
            model: 'uploadSessions',
            where: [
              { field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId },
              { field: 'status', operator: 'eq', value: 'aborted' },
            ],
            data: { fileId: null, ...(released ? { storageUploadId: null } : {}) },
            namespace,
          });
        }
        if (partsUnplaced) continue;

        const parts = await db.findMany<UploadPartRecord>({
          model: 'uploadParts',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          select: ['partNumber'],
          namespace,
        });

        if (session.uploadMode === 'proxy' && isUploadKey(proxyPartKey(session.storageKey, 1))) {
          const keys = parts.map((part) => proxyPartKey(session.storageKey, part.partNumber));
          // A failed lookup fails the delete, which can be retried: the part rows are still there.
          const imported = await findImportedKeys({ db, namespace, policies }, keys, sessionStorageTarget);
          for (const key of keys) {
            if (imported.has(key)) continue;
            try {
              await storage.deleteObject({ key, target: sessionStorageTarget });
            } catch {
              // Best-effort cleanup for proxy temp parts.
            }
          }
        }

        await db.deleteMany({
          model: 'uploadParts',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
          namespace,
        });
      }

      await db.deleteMany({
        model: 'filePermissions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      await db.deleteMany({
        model: 'fileShares',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      // Retry-safe order. Everything the version objects need (their refs, the
      // bytes they free and the refs other files hold) is read before the version
      // rows go, and the objects are removed and their quota released right after.
      // A failure in any later step leaves the artifact rows and the file row in
      // place, so a retry still finds and removes them.
      //
      // Each object this deletion removes is recorded (see
      // `recordFileDeletionObject`) before the rows naming it go, and the
      // record is retired once storage confirms the delete. A failed delete
      // keeps it as the object's only locator (see `recordFileDeletionObject`),
      // and a version's bytes are released here all the same: the file is gone.
      //
      // Versions go before artifacts are listed. A queued processing job checks
      // its version after writing, so an artifact it writes before the version
      // removal is in the list below, and one it writes later is removed by the job.
      const fileStorageTarget = resolveStorageTarget(filePolicy ?? {});
      const artifactStorageTarget = resolveArtifactStorageTarget(filePolicy ?? {});
      // An adapter without named targets has one store: a key is one object there.
      const hasOneStore = typeof storage.capabilitiesForTarget !== 'function';
      const versionObjects = new Map<string, { target: string; key: string; versionId: string }>();
      // Another file keeps an object when it names the key in the same target, in
      // the target of this file's policy, or, for an object outside that target,
      // without a recorded target (see `matchUnplaced`).
      const candidateRefs = new Set<string>();
      const movedRefs = new Set<string>();
      for (const version of versions) {
        const target = versionStorageTarget(version, filePolicy);
        const identity = hasOneStore ? version.storageKey : storageRef(target, version.storageKey);
        // The smallest version ID, so a retry, whatever order it reads the rows in, writes the same record.
        const recorded = versionObjects.get(identity);
        if (recorded === undefined || version.versionId < recorded.versionId) {
          versionObjects.set(identity, { target, key: version.storageKey, versionId: version.versionId });
        }
        candidateRefs.add(storageRef(target, version.storageKey)).add(storageRef(fileStorageTarget, version.storageKey));
        if (target !== fileStorageTarget) movedRefs.add(storageRef(target, version.storageKey));
      }
      const versionRefsReferencedElsewhere = await findReferencedStorageRefs(
        { db, namespace, policies, anyTarget: hasOneStore, matchUnplaced: movedRefs },
        candidateRefs,
        { fileId },
      );
      const versionRecordIds = new Map<string, string>();
      for (const { target, key, versionId } of versionObjects.values()) {
        const ref = storageRef(target, key);
        if (versionRefsReferencedElsewhere.has(ref) || versionRefsReferencedElsewhere.has(storageRef(fileStorageTarget, key))) continue;
        versionRecordIds.set(ref, await recordFileDeletionObject(
          { db, namespace },
          { fileId, versionId, storageKey: key },
          target,
          'version',
        ));
      }

      // An import that found its file gone may have removed its version again since
      // the list was read, and then took its usage back itself (see confirmClaim).
      // One that does so after this read is refunded twice: only a transaction
      // could rule that out.
      const remaining = await db.findMany<FileVersionRecord>({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        select: ['versionId', 'storageKey', 'size'],
        namespace,
      });
      // By key: a file's versions with one key share an object that was charged once.
      const chargedBytesByKey = new Map<string, number>();
      for (const version of remaining) {
        // A charged version may still reference the same object as a refused one.
        if (refusedVersionIds.has(version.versionId)) continue;
        chargedBytesByKey.set(version.storageKey, Math.max(chargedBytesByKey.get(version.storageKey) ?? 0, version.size));
      }

      await db.deleteMany({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      let totalBytesFreed = 0;
      for (const [ref, recordId] of versionRecordIds) {
        const { key } = parseStorageRef(ref);
        totalBytesFreed += chargedBytesByKey.get(key) ?? 0;
        chargedBytesByKey.delete(key);
        await deleteRecordedObject(ref, recordId, fileId, 'version');
      }

      if (quota && totalBytesFreed > 0) {
        await quota.recordUsage({
          // The reserved owner 'anonymous' is the provider's unset principal,
          // the account its uploads were charged to.
          principalId: file.ownerId && file.ownerId !== 'anonymous' ? file.ownerId : undefined,
          tenantId: file.tenantId ?? undefined,
          bytes: -totalBytesFreed,
        });
      }

      const artifacts = await db.findMany<FileArtifactRecord>({
        model: 'fileArtifacts',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      // An artifact object is deleted where its row recorded publishing it, as
      // reads find it; the file's current policy decides only for a row that
      // recorded no target. A
      // server object no row names any more is never deleted here, and its
      // record stays: its key is a processor's, which another file may publish
      // again between any reference check and a delete, so reclaiming it needs
      // coordination with publishers that file deletion does not have.
      const displacedServerObject = (artifact: FileArtifactRecord) =>
        artifact.kind === DISPLACED_OBJECT_KIND && artifactSourceOf(artifact) !== 'client';
      const targetOf = (artifact: FileArtifactRecord) => recordedStorageTarget(artifact) ?? artifactStorageTarget;
      const refOf = (artifact: FileArtifactRecord) => storageRef(targetOf(artifact), artifact.storageKey);
      const artifactStorageRefs = new Set<string>();
      const serverArtifactByRef = new Map<string, FileArtifactRecord>();
      for (const artifact of artifacts) {
        if (artifact.kind !== PROCESSING_RUN_KIND && !displacedServerObject(artifact)) {
          artifactStorageRefs.add(refOf(artifact));
          if (artifactSourceOf(artifact) !== 'client' && !RECORD_KINDS.includes(artifact.kind)) {
            const recorded = serverArtifactByRef.get(refOf(artifact));
            // The smallest version ID, as for version objects above.
            if (recorded === undefined || artifact.versionId < recorded.versionId) serverArtifactByRef.set(refOf(artifact), artifact);
          }
        }
      }

      const artifactRefsReferencedElsewhere = await findReferencedStorageRefs(
        { db, namespace, policies },
        artifactStorageRefs,
        { fileId },
      );
      const artifactRecordIds = new Map<string, string>();
      for (const [ref, artifact] of serverArtifactByRef) {
        if (artifactRefsReferencedElsewhere.has(ref)) continue;
        artifactRecordIds.set(ref, await recordFileDeletionObject({ db, namespace }, artifact, targetOf(artifact), 'artifact'));
      }

      // A client object's key is its upload's alone, so the record of one
      // stays until `cleanupOrphanedArtifacts` confirms its delete, whatever
      // happens to the deletes below or to a concurrent upload's: each client
      // artifact row becomes such a record, and upload and displaced-object
      // records stay.
      const clientRowIds = artifacts
        .filter((artifact) => artifactSourceOf(artifact) === 'client' && !RECORD_KINDS.includes(artifact.kind))
        .map((artifact) => artifact.artifactId);
      if (clientRowIds.length > 0) {
        await db.updateMany({
          model: 'fileArtifacts',
          where: [{ field: 'artifactId', operator: 'in', value: clientRowIds }],
          data: { kind: DISPLACED_OBJECT_KIND },
          namespace,
        });
      }
      await db.deleteMany({
        model: 'fileArtifacts',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'kind', operator: 'not_in', value: RECORD_KINDS },
        ],
        namespace,
      });
      await db.deleteMany({
        model: 'uploadSessions',
        where: openSessionsWhere,
        namespace,
      });

      for (const uploadSessionId of markedSessions) await markPublication(uploadSessionId, true);
      await db.delete({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      for (const ref of artifactStorageRefs) {
        if (artifactRefsReferencedElsewhere.has(ref)) continue;
        const recordId = artifactRecordIds.get(ref);
        await (recordId ? deleteRecordedObject(ref, recordId, fileId, 'artifact') : deleteClientObject(ref));
      }

      events.emit('file:deleted', createFileDeletedEvent({
        fileId,
        ownerId: file.ownerId,
        tenantId: file.tenantId || undefined,
      }, ctx.requestId));

      logger?.info('File deleted', {
        fileId,
        ownerId: file.ownerId,
        tenantId: file.tenantId,
        requestId: ctx.requestId,
      });
    },

    async listVersions(
      fileId: string,
      ctx: FileProviderContext,
      page?: { limit?: number; offset?: number },
    ): Promise<{ versions: FileVersionRecord[] }> {
      const file = await readFile(fileId, ctx);

      const versions = await db.findMany<FileVersionRecord>({
        model: 'fileVersions',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        orderBy: [
          { field: 'createdAt', direction: 'desc' },
          { field: 'versionId', direction: 'desc' },
        ],
        namespace,
      });
      const offset = page?.offset ?? 0;
      const end = page?.limit === undefined ? undefined : offset + page.limit;

      // Paged after the filter, so a page is never short of the file's versions.
      return {
        versions: versions.filter((version) => isVersionOfFile(file, version)).slice(offset, end).map(withoutFileGeneration),
      };
    },

    /** Whether the principal may read an existing file: the authorizer or a read grant. Missing files read as false. */
    async canReadFile(fileId: string, ctx: FileProviderContext): Promise<boolean> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });
      if (!file) {
        return false;
      }
      if (!(await canReadFile(file, ctx, await getReadableGrantFileIds(ctx)))) return false;
      noteFile(file);
      return true;
    },

    async canWriteFile(fileId: string, ctx: FileProviderContext): Promise<boolean> {
      const file = await db.findOne<FileRecord>({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: fileId }],
        namespace,
      });

      if (!file) {
        return true;
      }

      if (!(await authorizer.canWrite(withoutFileGeneration(file), ctx))) return false;
      noteFile(file);
      return true;
    },

    async getVersion(fileId: string, versionId: string, ctx: FileProviderContext): Promise<FileVersionRecord & { fileId: string }> {
      const file = await readFile(fileId, ctx);
      const version = await getVersionChecked(file, versionId);
      return { ...withoutFileGeneration(version), fileId };
    },

    async getDownloadUrlWithBinding(fileId: string, versionId: string, ctx: FileProviderContext): Promise<{
      url: string;
      headers?: Record<string, string>;
    }> {
      return this.getDownloadUrl(fileId, versionId, ctx);
    },
  };

  return { files, readFileForDownload, readVersionForDownload };
}

export type FileService = ReturnType<typeof createFileService>;
