import type { Adapter, WhereClause } from '@superfunctions/db';
import { getStorageCapabilities, type StorageAdapter, type StorageTargetName } from '@superfunctions/storage';
import { isNotFoundError } from '@superfunctions/storage/internal/errors';
import type { FileProviderContext } from '@superfunctions/files';
import {
  computeStoragePath,
  matchesContentType,
  resolveArtifactStorageTarget,
  resolveStorageTarget,
  unsafeStorageKeyReason,
  type Policy,
  type PolicyRegistry,
} from '../policies.js';
import type { FileFnEventEmitter } from '../events.js';
import { redactSecrets, type Logger } from '../observability/logger.js';
import type { DeduplicationService } from '../dedup/service.js';
import { emitIsolated, triggerStoredProcessing, type ProcessingService } from '../processing/service.js';
import * as errors from '../errors.js';
import { createHash, randomBytes } from 'crypto';
import { containsFileFnVersionId, generateClaimNonce, generateFileFnId, generateFileGenerationId, isUploadKey, matchesFileGeneration, stitchKey } from '../ids.js';
import { parseRequestedFileId, SERIALIZED_WAIT_TIMEOUT_MS } from './file-id.js';
import { assertValidUploadInit, type UploadInitInput } from './input.js';
import { createFileCommitLock, runFileFnSerialized } from '../files/file-commit-lock.js';
import { isDuplicateKeyError } from '../files/import.js';
import { fileVersionGeneration, hasSameGeneration, isVersionOfFile } from '../files/versions.js';
import { isAnonymousContext } from '../authz/ownership.js';
import { findImportedKeys, findStorageRefUse, isObjectAbsent, isUploadAbsent, storageRef, type StorageRefUse } from '../storage-references.js';
import {
  createUploadStartedEvent,
  createPartRecordedEvent,
  createFileUploadedEvent,
} from '../events.js';
import { recordQuotaDenial, recordUploadFailure, type FileFnMetrics } from '../metrics.js';

export interface QuotaProvider {
  checkQuota(input: { principalId?: string; tenantId?: string; requestedBytes: number }): Promise<{
    allowed: boolean;
    current: number;
    limit: number;
    warning?: string;
  }>;
  recordUsage(input: { principalId?: string; tenantId?: string; bytes: number }): Promise<void>;
  getUsage?(principalId?: string, tenantId?: string): Promise<{ current: number; limit: number }>;
}

export interface FileWriteAuthChecker {
  canWriteFile(fileId: string, ctx: FileProviderContext): Promise<boolean>;
}

export interface UploadSessionServiceConfig {
  db: Adapter;
  storage: StorageAdapter;
  policies: PolicyRegistry;
  events: FileFnEventEmitter;
  logger?: Logger;
  /** Counts upload failures and quota denials. Omitted, those observations are skipped. */
  metrics?: FileFnMetrics;
  quota?: QuotaProvider;
  dedup?: DeduplicationService;
  fileWriteChecker?: FileWriteAuthChecker;
  /** A whole service, or only its `triggerProcessing`, which each completed upload calls. */
  processingService?: ProcessingService | Pick<ProcessingService, 'triggerProcessing'>;
  namespace?: string;
  defaultChunkSizeBytes?: number;
  uploadSessionTtlSeconds?: number;
  signedUrlTtlSeconds?: number;
  /**
   * How long a completion may hold its upload session in `completing` before
   * another completion call may take the session over (for example after the
   * completing process crashed). Defaults to 900 (15 minutes).
   */
  completionTimeoutSeconds?: number;
  generateId?: () => string;
  /**
   * The database adapter the host passed (before FileFn wraps it). On adapters
   * with unique constraints, in-process completion serialization of a fileId is
   * scoped to it. Defaults to `db`.
   */
  databaseIdentity?: object;
}

export interface CreateSessionInput {
  policy: string;
  fileName: string;
  size: number;
  mimeType: string;
  /**
   * File ID the client chose, matching `file_[A-Za-z0-9_-]{8,64}`. `null` or
   * omitted lets the server generate one. Validated at runtime: the route
   * passes the JSON body through unchanged.
   */
  fileId?: string | null;
  metadata?: Record<string, unknown>;
  idempotencyKey?: string;
}

/** How `createSession` was called (set by the `upload/init` route). */
export interface CreateSessionOptions {
  /**
   * The key came only in the JSON body, the form `@filefn/client` before 0.5
   * sends (deprecated, honored for one minor version). Such a client ignores
   * the replay fields of the answer, signs parts `1..totalParts` and then
   * calls completion. A replay returns its session while parts can still be
   * uploaded (`pending`, or `in_progress` with no completion started), and a
   * session that completed or whose completion started with `totalParts: 0`,
   * so the client signs no part and its completion call returns (or
   * finishes) the one publication. An aborted or expired session, which
   * published nothing, or a different payload under the key gets a fresh
   * session without the key instead.
   */
  legacyBodyKey?: boolean;
  /**
   * An HTTP `upload/init`. Its keyed replay of a completed session whose file
   * a delete marked is refused (uploadAlreadyCompleted, which clients replay
   * later under the same key) instead of answering `versionConfirmed: false`:
   * published clients, the offline queue included, read the version back on
   * anything but true and could settle on it while its rows still exist.
   */
  httpReplay?: boolean;
}

/** Whether a replayed session is one a pre-0.5 client (which signs parts) can still finish. */
function resumableByLegacyClient(state: { status: string; completionStarted?: boolean }): boolean {
  return state.status === 'pending' || (state.status === 'in_progress' && !state.completionStarted);
}

export interface UploadSession {
  uploadSessionId: string;
  // 'refused' is a completion refused at commit or admission whose own objects
  // may still need deleting; clients see it as 'aborted'. 'completing' is held
  // by one completion call (see claimCompletion); 'publishing' records the
  // version that call decided to publish (completionPublication), which any
  // completion call then finishes. Clients see both as 'in_progress'.
  status: 'pending' | 'in_progress' | 'completing' | 'publishing' | 'completed' | 'aborted' | 'refused';
  policy: string;
  fileId: string | null;
  fileName: string;
  mimeType: string;
  size: number;
  uploadMode: string;
  chunkSizeBytes: number;
  totalParts: number;
  storageKey: string;
  storageUploadId: string | null;
  /** The storage target used to allocate the multipart upload. */
  uploadtarget?: string | null;
  ownerId: string;
  tenantId: string | null;
  metadata?: Record<string, unknown> | null;
  expiresAt: string;
  createdAt: string;
  /** The caller-scoped key of a session this server created (scopeIdempotencyKey). */
  scopedIdempotencyKey?: string | null;
  /**
   * Only on rows of earlier servers: the client's raw key (0.6 and earlier) or
   * its scoped value (0.7 and 0.8). Never given a value any more.
   */
  idempotencyKey?: string | null;
  idempotencyPayloadHash?: string | null;
  /** Admission state, or the cleanup revision once a completed publication is deleted. */
  admission?: string | null;
  completionVersionId?: string | null;
  /**
   * The claim of the completion call holding the session ('completing'):
   * `<ISO time> <random>`, the time the call claimed the session. A
   * 'publishing' session's claim also carries the revision of its publication
   * (see revisedClaim). Conditional writes match on it.
   */
  completionClaim?: string | null;
  completionStitchBuckets?: CompletionStitchBuckets | null;
  /** The init's target row, or the work a publication must finish. */
  completionPublication?: CompletionPublication | null;
  uploadSessionToken?: string | null;
  uploadSessionTokenHash?: string | null;
}

/**
 * The commit record of an upload completion, written with the move to
 * 'publishing' before the version or the file is written. `baseVersionId` is
 * the file's version the publication replaces (null: it creates the file).
 * `unusedKeys` are the session's objects the version does not use, deleted
 * once the session is completed.
 */
export interface CompletionPublication {
  versionId: string;
  storageKey: string;
  /** Target where completion verified the object. Older publications omit it. */
  storageTarget?: string;
  checksumSha256Base64: string | null;
  baseVersionId: string | null;
  /** The mark of the file this upload replaces. A server from before marks records none. */
  baseGenerationId?: string | null;
  /** At init, the base is the file the upload's ID named then, null for a new file. */
  targetAtInit?: true;
  /** Chosen and journaled before inserting the file row. */
  createdGenerationId?: string;
  /** Earlier attempts can still leave a late insert with one of these marks. */
  priorCreationGenerationIds?: string[];
  /** An insert may have landed even if its confirmation has not been saved. */
  fileCreationAttempted?: true;
  /** The file insert succeeded, or this publication's own row was read back. */
  fileCreationConfirmed?: true;
  unusedKeys: string[];
  /** Recorded buckets for unused proxy stitches. Null means the write used an unresolved adapter default. */
  unusedKeyTargets?: Record<string, RecordedStitchTarget>;
  /** The call that completed the session. */
  finishedBy?: string;
  /**
   * Set by deleteFile on a completed session once the file is being deleted
   * (with fileDeletedAt and the session's completionClaim FILE_DELETED_CLAIM,
   * the expiry sweep's record of it).
   */
  fileDeleted?: boolean;
  fileDeletedAt?: string;
}

// The completionClaim deleteFile writes on a completed session of a file it
// deletes: the expiry sweep's record of the publication whose late rows it
// removes (see cleanupExpiredSessions). Mirrored in files/service.ts.
export const FILE_DELETED_CLAIM = 'file-deleted';
export const COMPLETED_PUBLICATION_UPDATE_ATTEMPTS = 3;

// Both file deletion and the sweep rewrite the publication. Match the claim
// and its cleanup revision so neither can restore an older journal.
export function completedPublicationWhere(
  session: Pick<UploadSession, 'uploadSessionId' | 'completionClaim' | 'admission'>,
): WhereClause[] {
  return [
    { field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId },
    { field: 'status', operator: 'eq', value: 'completed' },
    { field: 'completionClaim', operator: 'eq', value: session.completionClaim ?? null },
    { field: 'admission', operator: 'eq', value: session.admission ?? null },
  ];
}

// Thrown inside rollForward when the session no longer holds the publication a
// call read (another call rewrote, completed or refused it).
class PublicationMoved extends Error {
  constructor(readonly current: UploadSession | null) {
    super('Upload session publication moved on');
  }
}

/**
 * The account a file's storage is charged to: its owner (the session's owner
 * for a new file). Usage is recorded and refunded (when the file is deleted)
 * against the same account, so a writer with a grant adds to the owner's
 * usage, not their own.
 */
type QuotaAccount = { principalId?: string; tenantId?: string };

type CompletedUpload = { uploadSessionId?: string; fileId: string; versionId: string };

/** The `files` row fields a publication reads. */
interface StoredFile {
  fileId: string;
  currentVersionId: string;
  generationId?: string | null;
  originVersionId?: string | null;
  ownerId?: string;
  tenantId?: string | null;
}

type PublishOutcome =
  | { kind: 'completed'; versionId: string; storageKey: string; quotaAccount: QuotaAccount; generation: ReturnType<typeof fileVersionGeneration> | null }
  | { kind: 'refused'; session: UploadSession }
  | { kind: 'other'; current: UploadSession | null };

// Upload completion serializes, through the process-wide serializer it shares
// with import (see files/file-commit-lock.ts), the calls completing one upload
// session and, per namespace and fileId, the commit decisions (database steps
// only, never storage I/O). On adapters without unique constraints, which are
// single-process, the fileId key is the only guard and is scoped to one store
// (see createFileCommitLock). With unique constraints it is scoped to the
// adapter object. Keys: `session\0...` then `file\0...`, always acquired in that
// order. A call that waits longer than SERIALIZED_WAIT_TIMEOUT_MS for its
// session key fails with the retryable 409 FILEFN_UPLOAD_COMPLETION_IN_PROGRESS
// before changing anything; so does one that waits that long, before its
// storage step, for a commit of its fileId already running. A call waiting for
// its fileId key to commit has already completed its storage upload, which a
// retry could not redo, so it keeps waiting (unless it may take the key, see
// fileKeyEvictableAt); that key is only held for database steps.
const runSerialized = runFileFnSerialized;

function isIdempotencyConflict(error: unknown): boolean {
  return error instanceof errors.FileFnError && error.code === errors.ErrorCodes.IDEMPOTENCY_CONFLICT;
}

// What adoptLegacyPublication throws when an earlier publication cannot be
// confirmed yet (its object is not confirmed in storage). Any other error (a
// failed read) says nothing about the session and is passed on.
function isInconclusiveAdoption(error: unknown): boolean {
  return error instanceof errors.FileFnError && error.code === errors.ErrorCodes.UPLOAD_COMPLETION_IN_PROGRESS;
}

function isAbortedStatus(status: string): boolean {
  return status === 'aborted' || status === 'refused';
}

// A completed session whose file a delete marked (see CompletionPublication.fileDeleted).
function isFileDeletedSession(session: Pick<UploadSession, 'completionPublication'>): boolean {
  return Boolean(session.completionPublication?.fileDeleted || session.completionPublication?.fileDeletedAt);
}

function recordedPublication(session: Pick<UploadSession, 'completionPublication'>): CompletionPublication | undefined {
  const record = session.completionPublication;
  return record && !record.targetAtInit ? record : undefined;
}

// How often a completion call polls a session another process is completing.
const COMPLETION_POLL_INTERVAL_MS = 200;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateDefaultId(): string {
  return generateFileFnId('upl');
}

// Stands in for the metadata in the fingerprint payload, to be replaced by
// the metadata's JSON text (no field before `md` can hold control characters).
const METADATA_PLACEHOLDER = '\u0000filefn-metadata\u0000';

function hashPayload(
  input: CreateSessionInput,
  ctx: { principalId?: string; tenantId?: string },
  metadataJson?: string,
): string {
  const payload = {
    p: input.policy,
    fn: input.fileName,
    s: input.size,
    mt: input.mimeType,
    fid: input.fileId,
    md: metadataJson === undefined ? input.metadata : METADATA_PLACEHOLDER,
    pr: ctx.principalId,
    tn: ctx.tenantId
  };
  let str = JSON.stringify(payload);
  if (metadataJson !== undefined) {
    // The metadata as JSON.stringify wrote it from the caller's value (its
    // property order included), so fingerprints match those made before
    // metadata was normalized.
    str = str.replace(`"md":${JSON.stringify(METADATA_PLACEHOLDER)}`, () => `"md":${metadataJson}`);
  }
  return createHash('sha256').update(str).digest('hex');
}

// A keyed session's `admission` until its init admits it (see
// admitOwnKey): this server never gives it to a replay. Its key and payload
// hash are stored as for an admitted session.
const PENDING_ADMISSION = 'pending';
// Bound one sweep's scan of expired keys from earlier servers to batches of
// at most 90 session IDs (D1 binds at most 100 parameters).
const LEGACY_KEY_BATCH = 90;
const LEGACY_KEY_BATCHES = 10;
// Outside both the current and historical formats for generated upload IDs.
const LEGACY_KEY_CURSOR_ID = 'filefn:legacy-key-sweep';
const SWEEP_READ_BATCH = 16;

/**
 * The value stored in `uploadSessions.scopedIdempotencyKey`: the client's key
 * hashed with the caller's owner and tenant, so the (unique) column is per
 * caller. 0.7 and 0.8 stored it in `idempotencyKey`, beside the raw keys of 0.6.
 */
function scopeIdempotencyKey(idempotencyKey: string, ctx: FileProviderContext): string {
  const scope = JSON.stringify([ctx.principalId || 'anonymous', ctx.tenantId || null, idempotencyKey]);
  return `idem_${createHash('sha256').update(scope).digest('hex')}`;
}

function isAnonymousSession(session: UploadSession): boolean {
  return session.ownerId === 'anonymous';
}

function generateUploadSessionToken(): string {
  return `upls_live_${randomBytes(18).toString('base64url')}`;
}

function hashUploadSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function isExpiredAt(expiresAt: string): boolean {
  const expiresAtMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresAtMs)) {
    return true;
  }
  return expiresAtMs <= Date.now();
}

// Store expiry as a refusal so 0.7 workers honor the same terminal decision.
const EXPIRED_ADMISSION = { status: 'refused', admission: 'expired' } as const;

function isRecordedExpiry(session: Pick<UploadSession, 'status' | 'admission'>): boolean {
  return session.status === EXPIRED_ADMISSION.status && session.admission === EXPIRED_ADMISSION.admission;
}

function assertSessionTakesParts(session: UploadSession): void {
  if (isRecordedExpiry(session)) throw errors.uploadExpired();
  if (isAbortedStatus(session.status)) throw errors.uploadAborted();
  if (session.status === 'completed') throw errors.uploadAlreadyCompleted();
  if (session.status === 'completing' || session.status === 'publishing') throw errors.uploadCompletionInProgress();
  if (isExpiredAt(session.expiresAt)) throw errors.uploadExpired();
}

async function forEachBodyChunk(
  body: ReadableStream | Blob | Buffer,
  onChunk: (chunk: Uint8Array) => Promise<void> | void
): Promise<void> {
  if (body instanceof ReadableStream) {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        await onChunk(chunk);
      }
    } catch (err) {
      // Stop the producer (an oversized or failed upload), keeping the error.
      // Not awaited: cancelling one branch of a tee can wait on the other.
      void reader.cancel(err).catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
    return;
  }

  if (body instanceof Blob) {
    await onChunk(new Uint8Array(await body.arrayBuffer()));
    return;
  }

  if (Buffer.isBuffer(body)) {
    await onChunk(body);
    return;
  }

  throw new Error('Unsupported body type for proxy upload');
}

/**
 * The storage target a cleanup resolved once. The expiry sweep adds `confirm`,
 * asked right before each delete: false once the target can no longer be
 * trusted, and the cleanup then deletes nothing more and keeps its record.
 */
interface CleanupTarget {
  target: StorageTargetName | undefined;
  confirm?: () => boolean;
  ownImplicitKey?: string;
  warnUnconfirmed?: () => void;
}

function isConfirmed(cleanup: CleanupTarget): boolean {
  return cleanup.confirm?.() ?? true;
}

/** One reference lookup: what uses the refs, and the storage target its keys were checked (and are deleted) on. */
interface ReferenceCheck extends CleanupTarget {
  use: StorageRefUse;
}

/** Null records that the attempt used the adapter's implicit route. */
type RecordedStitchTarget = string | null;

interface StitchAttempt {
  key: string;
  target?: RecordedStitchTarget;
}

interface CompletionStitchBuckets {
  /** The snapshot belongs to this nonce, including across publication revisions. */
  nonce: string;
  plain?: { nonce: string; target?: RecordedStitchTarget };
  retakes?: Record<string, RecordedStitchTarget>;
}

function isStitchBucketRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordedStitchTarget(value: unknown): value is RecordedStitchTarget {
  return value === null || typeof value === 'string';
}

function hasReadableStitchBuckets(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (!isStitchBucketRecord(value) || typeof value.nonce !== 'string') return false;
  const { plain, retakes } = value;
  return (plain === undefined || (isStitchBucketRecord(plain) && typeof plain.nonce === 'string' &&
    (plain.target === undefined || isRecordedStitchTarget(plain.target)))) &&
    (retakes === undefined || (isStitchBucketRecord(retakes) && Object.values(retakes).every(isRecordedStitchTarget)));
}

type StitchClaim = Pick<UploadSession, 'completionClaim' | 'completionStitchBuckets'>;

function stitchStorageTarget(attempt: StitchAttempt, fallback?: string): string | undefined {
  return attempt.target === undefined ? fallback : attempt.target ?? undefined;
}

/**
 * The policies' storage targets as they are now, for one expiry sweep: its
 * reference lookup resolves every row against this one view (`registry`), and
 * `confirmedTarget` tells whether the view still holds for a policy.
 */
function snapshotPolicies(policies: PolicyRegistry) {
  // A registry that cannot list its policies still has those the sweep asks for.
  const list = () => policies.list?.() ?? [];
  const seen = new Map<string, Policy | undefined>(list().map((policy) => [policy.name, { ...policy }]));
  const registry: Pick<PolicyRegistry, 'get'> = {
    get(name) {
      if (!seen.has(name)) {
        // Listed only now: registered since the sweep started, so it was
        // missing then and may not be the policy that wrote the objects.
        const added = list().some((policy) => policy.name === name);
        const policy = added ? undefined : policies.get(name);
        seen.set(name, policy && { ...policy });
      }
      return seen.get(name);
    },
  };
  // The targets a policy moved onto or off since: the lookup placed its files'
  // objects in a bucket they are no longer read from, so it may have missed a
  // reference. A move seen once counts, also when the policy moves back.
  const moved = new Set<string>();
  const noteMoves = () => {
    for (const name of new Set([...seen.keys(), ...list().map((policy) => policy.name)])) {
      const before = seen.get(name) ?? {};
      const now = policies.get(name) ?? {};
      for (const resolve of [resolveStorageTarget, resolveArtifactStorageTarget]) {
        if (resolve(before) !== resolve(now)) moved.add(resolve(before)).add(resolve(now));
      }
    }
  };
  return {
    registry,
    /** The policy's target; undefined when the policy is missing, or when it or another one moved onto or off its target. */
    confirmedTarget(name: string): string | undefined {
      const policy = registry.get(name);
      noteMoves();
      if (!policy || !policies.get(name)) return undefined;
      const target = resolveStorageTarget(policy);
      return moved.has(target) ? undefined : target;
    },
  };
}

export function createUploadSessionService(config: UploadSessionServiceConfig) {
  const {
    db,
    storage,
    policies,
    events,
    logger,
    metrics,
    quota,
    dedup,
    fileWriteChecker,
    processingService,
    namespace = 'filefn',
    defaultChunkSizeBytes = 8 * 1024 * 1024, // 8 MiB
    uploadSessionTtlSeconds = 86400, // 24h
    signedUrlTtlSeconds = 900, // 15m
    completionTimeoutSeconds = 900, // 15m
    generateId = generateDefaultId,
    databaseIdentity = db,
  } = config;

  // The per-fileId commit key. A holder stuck forever (for example a Workers
  // request cancelled when its client disconnected) stops blocking it where an
  // overlap is harmless: on adapters with unique constraints a call that has
  // waited out SERIALIZED_WAIT_TIMEOUT_MS takes the key, and the unique
  // `files.fileId` constraint arbitrates the two as it does calls in two
  // processes. Without unique constraints the key is taken only after the
  // holder's session has expired; a completion still running then is a session
  // expiring during its completion, which FileFn does not guard (FILE-14).
  const fileCommitLock = createFileCommitLock({ db, namespace, databaseIdentity });
  const { uniqueConstraints } = fileCommitLock;
  function fileKeyEvictableAt(expiresAt: string): number | undefined {
    if (uniqueConstraints) return 0;
    const expiresAtMs = Date.parse(expiresAt);
    return Number.isNaN(expiresAtMs) ? undefined : expiresAtMs;
  }
  function fileKeyOptions(session: UploadSession) {
    return {
      evictableAt: fileKeyEvictableAt(session.expiresAt),
      member: session.uploadSessionId,
      sharesKeyWith: fileCommitLock.sharesKeyWith,
    };
  }

  function selectUploadMode(storageTarget: string): string {
    const capabilities = getStorageCapabilities(storage, storageTarget);
    if (capabilities.signedUploadUrls && capabilities.multipart) {
      return 'multipart-signed-url';
    }
    if (capabilities.proxyStreamingUpload) {
      return 'proxy';
    }
    throw errors.noSupportedUploadMode();
  }

  function computeTotalParts(size: number, chunkSize: number): number {
    return Math.ceil(size / chunkSize);
  }

  // The most bytes one part may hold: the chunk size, or what is left of the
  // declared size for the last part. Bounds every part, so a session can never
  // store more than it declared (and was checked against policy and quota for).
  function maxPartBytes(session: Pick<UploadSession, 'size' | 'chunkSizeBytes' | 'totalParts'>, partNumber: number): number {
    if (partNumber < session.totalParts) return session.chunkSizeBytes;
    return Math.max(0, session.size - (session.totalParts - 1) * session.chunkSizeBytes);
  }

  function proxyPartKey(storageKey: string, partNumber: number): string {
    return `${storageKey}.part${partNumber}`;
  }

  // Since 0.4.1 init requires the key to contain the entire allocated ID.
  // Older servers could choose a different ID at completion, so a recorded
  // ID alone (or a different ID in the key) does not establish ownership.
  function hasAllocatedStorageKey(session: UploadSession): boolean {
    const { completionVersionId, storageKey } = session;
    return !!completionVersionId && storageKey.includes(completionVersionId);
  }

  // Deletes the session's proxy part objects, unless their keys can still be
  // imported (see `isUploadKey`) or a finished import uses one: its file then
  // owns it. Returns false if the lookup or any delete failed; callers that must
  // not lose track of the parts keep the session.
  // The S3-compatible multipart part limit, applied to every upload mode.
  const MAX_UPLOAD_PARTS = 10_000;
  const PART_DELETE_BATCH = 32;

  // `cleanup` is the target the expiry sweep resolved for the session.
  async function deleteProxyTempPartObjects(session: UploadSession, cleanup?: CleanupTarget): Promise<boolean> {
    if (session.uploadMode !== 'proxy' || !storage.deleteObject || !isUploadKey(proxyPartKey(session.storageKey, 1))) {
      return true;
    }
    const policy = policies.get(session.policy);
    const { target: storageTarget } = cleanup ?? { target: policy ? resolveStorageTarget(policy) : undefined };

    // The recorded parts, and every part number of the session (below).
    const recorded = await db.findMany<{ partNumber: number }>({
      model: 'uploadParts',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      select: ['partNumber'],
      namespace,
    });
    const partNumbers = new Set<number>(recorded.map((part) => part.partNumber));
    // Storage adapters that write in place and keep bytes on abort (for
    // example an older storage-local) can leave an unrecorded part: every part
    // number the session can have is covered (at most MAX_UPLOAD_PARTS). Only
    // for sessions with their own per-version key: a session created before
    // per-version keys can share its key with another session of the same
    // file, so only its recorded parts are its own.
    if (hasAllocatedStorageKey(session)) {
      for (let n = 1; n <= Math.min(session.totalParts ?? 0, MAX_UPLOAD_PARTS); n++) partNumbers.add(n);
    }

    const deleteObject = storage.deleteObject.bind(storage);
    let allDeleted = true;
    const keys = [...partNumbers].map((partNumber) => proxyPartKey(session.storageKey, partNumber));
    const imported = await findImportedKeys({ db, namespace, policies }, keys, storageTarget).catch(() => undefined);
    if (!imported) return false;
    const pending = keys.filter((key) => !imported.has(key));
    // Bounded batches, so a large session's cleanup neither runs one delete at
    // a time nor fires thousands at once.
    for (let i = 0; i < pending.length; i += PART_DELETE_BATCH) {
      if (cleanup && !isConfirmed(cleanup)) return false;
      await Promise.all(
        pending.slice(i, i + PART_DELETE_BATCH).map(async (key) => {
          try {
            await deleteObject({ key, target: storageTarget });
          } catch (error) {
            // A part that was never written is already gone.
            if ((error as { code?: string } | null)?.code !== 'STORAGE_NOT_FOUND') allDeleted = false;
          }
        }),
      );
    }
    return allDeleted;
  }

  // Deletes a part object written after its session ended, unless a finished
  // import uses it. Returns whether nothing is left to do. Tried again before it
  // gives up, since a session that is gone leaves no record for the sweep.
  async function deleteLatePart(session: UploadSession, partNumber: number, target: StorageTargetName | undefined): Promise<boolean> {
    const key = proxyPartKey(session.storageKey, partNumber);
    if (!storage.deleteObject || !isUploadKey(key)) return true;
    for (let attempt = 1; ; attempt++) {
      try {
        if (!(await findImportedKeys({ db, namespace, policies }, [key], target)).has(key)) await storage.deleteObject({ key, target });
        return true;
      } catch (error) {
        if (attempt < 3) continue;
        logger?.warn('Upload part written after its session ended was not deleted', {
          uploadSessionId: session.uploadSessionId,
          fileId: session.fileId ?? undefined,
          // Names the key, which log redaction shortens.
          versionId: session.completionVersionId ?? undefined,
          partNumber,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    }
  }

  // Without a configured checker the service trusts its caller, as at init.
  async function canWriteFileNow(fileId: string, ctx: FileProviderContext): Promise<boolean> {
    return fileWriteChecker ? fileWriteChecker.canWriteFile(fileId, ctx) : true;
  }

  const completionTimeoutMs = completionTimeoutSeconds * 1000;

  async function readSession(uploadSessionId: string): Promise<UploadSession | null> {
    const session = await db.findOne<UploadSession>({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      namespace,
    });
    return session?.uploadSessionId === LEGACY_KEY_CURSOR_ID ? null : session;
  }

  const legacyKeyCursorQuery = {
    model: 'uploadSessions', namespace,
    where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: LEGACY_KEY_CURSOR_ID }],
  };

  async function readLegacyKeyCursor(): Promise<string | undefined> {
    const row = await db.findOne<Pick<UploadSession, 'completionVersionId'>>({
      ...legacyKeyCursorQuery, select: ['completionVersionId'],
    });
    return row?.completionVersionId ?? undefined;
  }

  async function saveLegacyKeyCursor(start: string | undefined, after: string | undefined, now: string) {
    if (after === start) return;
    if (start !== undefined) {
      // Only the sweep still at this position may advance it or wrap to the start.
      const query = { ...legacyKeyCursorQuery, where: [
        ...legacyKeyCursorQuery.where, { field: 'completionVersionId', operator: 'eq' as const, value: start },
      ] };
      if (after === undefined) await db.deleteMany(query);
      else await db.updateMany({ ...query, data: { completionVersionId: after } });
      return;
    }

    // A completed record without a file, key or parts is inert to upload and
    // storage cleanup, including on earlier servers. Its version slot holds
    // the last scanned ID. Keep the record only while a scan needs to resume.
    await runSerialized(`legacy-key-sweep\u0000${fileCommitLock.scope}`, async () => {
      if (await readLegacyKeyCursor() !== undefined) return;
      try {
        await db.create({ model: legacyKeyCursorQuery.model, namespace, data: {
          uploadSessionId: LEGACY_KEY_CURSOR_ID, status: 'completed', completionVersionId: after,
          policy: '', fileName: '', mimeType: 'application/octet-stream', size: 0,
          uploadMode: 'proxy', chunkSizeBytes: 0, totalParts: 0, storageKey: '', ownerId: '',
          expiresAt: now, createdAt: now,
        } });
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
      }
    });
  }

  // A claim older than the completion timeout belongs to a completion that
  // crashed or stalled; another completion call may take the session over. A
  // stalled holder that resumes cannot undo what the call that took over did:
  // it stitches into an object of its own (attemptStorageKey), and it publishes
  // or refuses only through a write conditional on its claim (the move to
  // 'publishing', fenceRefusedSession), so one taken over writes no file or
  // version row.
  function isStaleClaim(session: UploadSession): boolean {
    const claimedAtMs = Date.parse((session.completionClaim ?? '').split(' ')[0].split('/')[0]);
    return Number.isNaN(claimedAtMs) || Date.now() - claimedAtMs >= completionTimeoutMs;
  }

  // Writes `data` to the session only while it still has `expected`'s status
  // (and claim, when given: null matches a session never claimed), through `db.update`: `updateMany`'s count is not
  // reliable on every adapter. `db.update` returns the row it wrote; a write
  // that matches no row throws (or returns nothing) and is lost. On a throw the
  // row read back decides: `applied` (the write landed after all), still
  // matching `expected` (the write itself failed: rethrown), or changed by
  // another writer first (lost).
  async function updateSessionIf(
    uploadSessionId: string,
    expected: Pick<UploadSession, 'status'> & { completionClaim?: string | null },
    data: Partial<UploadSession>,
    applied: (row: UploadSession) => boolean,
  ): Promise<{ applied: true } | { applied: false; current: UploadSession | null }> {
    const where: WhereClause[] = [
      { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
      { field: 'status', operator: 'eq', value: expected.status },
    ];
    const claimMatters = expected.completionClaim !== undefined;
    if (claimMatters) {
      where.push({ field: 'completionClaim', operator: 'eq', value: expected.completionClaim ?? null });
    }
    let failure: unknown;
    try {
      const updated = await db.update<UploadSession | null | undefined>({ model: 'uploadSessions', where, data, namespace });
      if (updated) return { applied: true };
    } catch (err) {
      failure = err;
    }
    const current = await readSession(uploadSessionId);
    if (current && applied(current)) return { applied: true };
    if (
      current &&
      current.status === expected.status &&
      (!claimMatters || (current.completionClaim ?? null) === (expected.completionClaim ?? null))
    ) {
      throw failure ?? new Error(`Conditional update of upload session ${uploadSessionId} did not apply`);
    }
    return { applied: false, current };
  }

  // Moves the session into 'completing' for the calling completion: from
  // 'pending' or 'in_progress', or from a stale claim. One call wins each state
  // of the row (its status and the claim it last had); an abort, which leaves
  // those states the same way, excludes it. Keep the claim history readable
  // by older servers and record the buckets in the same conditional write.
  async function claimCompletion(
    session: UploadSession,
    stitchTarget?: RecordedStitchTarget,
  ): Promise<{ claim: string; buckets?: CompletionStitchBuckets } | { current: UploadSession | null }> {
    const nonce = generateClaimNonce();
    let claim = `${new Date().toISOString()} ${nonce}`;
    const previous = stitchClaim(session);
    if (session.completionClaim) {
      const { nonce: previousNonce, kind, history } = previous;
      const nonces = kind === 'retake' && previousNonce ? [...history, previousNonce] : history;
      claim += nonces.length > 0 ? ` retake ${nonces.join(',')}` : ' retake';
    }
    let buckets: CompletionStitchBuckets | undefined;
    if (stitchTarget !== undefined) {
      const { plain } = previous;
      buckets = session.completionClaim
        ? { nonce, ...(plain && { plain }), retakes: { ...previous.buckets?.retakes, [nonce]: stitchTarget } }
        : { nonce, plain: { nonce, target: stitchTarget } };
    }
    const outcome = await updateSessionIf(
      session.uploadSessionId,
      { status: session.status, completionClaim: session.completionClaim ?? null },
      { status: 'completing', completionClaim: claim, ...(buckets && { completionStitchBuckets: buckets }) },
      (row) => row.status === 'completing' && row.completionClaim === claim,
    );
    return outcome.applied ? { claim, buckets } : { current: outcome.current };
  }

  // The claim of a 'publishing' session: the claim it moved there from (its
  // nonce and retake history, see attemptStorageKey) with a fresh random
  // revision after its time ("<time>/<revision> <nonce> ..."), written with
  // every move to 'publishing' and every rewrite of the publication. Writes
  // conditional on it apply only for a call holding the publication as it is
  // now, never for one that read an earlier decision, even one made within the
  // same millisecond.
  function claimNonce(claim: string | null | undefined): string {
    return (claim ?? '').split(' ').slice(1).join(' ');
  }
  function revisedClaim(claim: string | null): string {
    const [, ...rest] = (claim ?? `- ${generateClaimNonce()}`).split(' ');
    return [`${new Date().toISOString()}/${randomBytes(6).toString('hex')}`, ...rest].join(' ');
  }

  // Returns a claimed session to the status it was claimed from, after its
  // completion failed before publishing anything (it never moved to
  // 'publishing'), so the client can retry or abort at once. A failed release
  // leaves the claim to lapse. The row keeps the claim whose
  // stitched object may still exist (this one's, or the one it took over when
  // it left no object of its own), so the next completion, an abort or the
  // expiry sweep can find and delete that object, and the next claim is a
  // retake that stitches elsewhere.
  async function releaseClaim(
    uploadSessionId: string,
    claim: string,
    status: UploadSession['status'],
    previous?: StitchClaim,
  ): Promise<void> {
    try {
      // Conditional and count-free: a no-op once the session left this claim.
      await db.updateMany({
        model: 'uploadSessions',
        where: [
          { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
          { field: 'status', operator: 'eq', value: 'completing' },
          { field: 'completionClaim', operator: 'eq', value: claim },
        ],
        data: { status, completionClaim: claim, ...previous },
        namespace,
      });
    } catch {
      // The claim lapses after the completion timeout.
    }
  }

  // The checks a completion passes before it claims the session: every part
  // recorded, and the quota still allowing the session's size.
  async function admitCompletion(
    session: UploadSession,
    ctx: FileProviderContext,
  ): Promise<
    { parts: Array<{ partNumber: number; etag: string }> }
    | { error: Error; failure?: 'parts_missing' | 'quota' }
  > {
    const parts = await db.findMany<{ partNumber: number; etag: string }>({
      model: 'uploadParts',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      namespace,
    });
    if (parts.length !== session.totalParts) {
      return { error: errors.uploadIncomplete(), failure: 'parts_missing' };
    }
    if (!quota) return { parts };
    // One read of the file decides both the account and whether the caller
    // may write it: an existing file (not written by this session) is charged
    // to its owner, a new one to the session's owner.
    const file = session.fileId ? await rivalFile(session) : null;
    const account: QuotaAccount = file
      ? quotaAccountOf(file.ownerId, file.tenantId)
      : sessionQuotaAccount(session);
    const quotaResult = await quota.checkQuota({ ...account, requestedBytes: session.size });
    if (!quotaResult.allowed) {
      // A caller who can't write the file learns nothing about its owner's
      // usage: plain 403 (the session is left for the expiry sweep). One who
      // can't write it but passes is refused (403), fenced and cleaned by the
      // completion's own write check.
      if (file && !(await canWriteFileNow(session.fileId!, ctx))) {
        return { error: errors.forbidden({ fileId: session.fileId!, operation: 'replace' }) };
      }
      return {
        error: isCallersAccount(account, ctx)
          ? errors.quotaExceeded(quotaResult.current, quotaResult.limit, session.size)
          : errors.ownerQuotaExceeded(session.size),
        failure: 'quota',
      };
    }
    return { parts };
  }

  // Whether the session is still held by `claim`.
  async function holdsClaim(uploadSessionId: string, claim: string): Promise<boolean> {
    const holder = await readSession(uploadSessionId);
    return holder?.status === 'completing' && holder.completionClaim === claim;
  }

  // The object a completion of the session publishes. Multipart completion
  // writes no bytes of its own (storage assembles the recorded parts), so every
  // claim uses the session's key. A proxy completion stitches the bytes itself:
  // the first claim into the session's key, a retake (which may overlap an
  // earlier holder that stalled while writing) into a key of its own, so no two
  // completions ever write one object.
  function attemptStorageKey(session: UploadSession, claim: string): string {
    const [, nonce, kind] = claim.split(' ');
    return session.uploadMode === 'proxy' && kind === 'retake' && nonce
      ? stitchKey(session.storageKey, nonce)
      : session.storageKey;
  }

  function previousStitchClaim(session: UploadSession): StitchClaim {
    return {
      completionClaim: session.completionClaim ?? null,
      // Prisma's nullable JSON inputs need a sentinel for SQL null. An empty
      // nonce clears the snapshot without requiring an adapter-specific write.
      ...(session.uploadMode === 'proxy' && { completionStitchBuckets: session.completionStitchBuckets ?? { nonce: '' } }),
    };
  }

  function stitchClaim(session: UploadSession) {
    const [, nonce, kind, carried = ''] = (session.completionClaim ?? '').split(' ');
    const history = carried.split(',').filter(Boolean);
    const saved = session.completionStitchBuckets;
    // A rollback writer may leave the column untouched. An unrelated claim
    // cannot inherit it. A takeover of a retake preserves its nonce in history.
    const buckets = saved && (saved.nonce === nonce || history.includes(saved.nonce)) ? saved : undefined;
    const plain = kind === 'retake' || buckets?.plain?.nonce === nonce
      ? buckets?.plain : nonce ? { nonce } : undefined;
    return { nonce, kind, history, buckets, plain };
  }

  function claimStitches(session: UploadSession): StitchAttempt[] {
    const { nonce, kind, history, buckets, plain } = stitchClaim(session);
    if (session.uploadMode !== 'proxy' || !nonce) return [];
    const retakes = kind === 'retake' ? [nonce, ...history.filter((earlier) => earlier !== nonce)] : history;
    const attempts: StitchAttempt[] = retakes.map((earlier) => ({
      key: stitchKey(session.storageKey, earlier),
      target: buckets?.retakes?.[earlier],
    }));
    if (plain) attempts.push({ key: session.storageKey, target: plain.target });
    return attempts;
  }

  function sessionStorageTarget(session: UploadSession): string {
    return session.uploadtarget ?? resolveStorageTarget(policies.get(session.policy) ?? {});
  }

  function defaultStitchBucket(): RecordedStitchTarget {
    const router = storage as StorageAdapter & { defaultTarget?: string; targets?: readonly string[] };
    const { defaultTarget, targets, capabilitiesForTarget } = router;
    if (typeof defaultTarget !== 'string' || !Array.isArray(targets) ||
        !targets.includes(defaultTarget) || typeof capabilitiesForTarget !== 'function') return null;
    try {
      return capabilitiesForTarget.call(router, defaultTarget) ? defaultTarget : null;
    } catch {
      return null;
    }
  }

  // What uses these objects: one lookup, whatever their number or buckets.
  async function checkReferences(attempts: StitchAttempt[], fallback: CleanupTarget): Promise<ReferenceCheck> {
    const candidates = new Set(attempts.map((attempt) => attemptRef(attempt.key, stitchStorageTarget(attempt, fallback.target))));
    return { ...fallback, use: await findStorageRefUse({ db, namespace, policies, anyTarget: true }, candidates) };
  }

  function stitchCheck(session: UploadSession, attempt: StitchAttempt, fallback: ReferenceCheck): ReferenceCheck | undefined {
    if (attempt.target === null) {
      // The adapter's implicit route may differ from the one the writer used.
      if (attempt.key === fallback.ownImplicitKey) return { target: undefined, use: fallback.use };
      if (fallback.warnUnconfirmed) fallback.warnUnconfirmed();
      else warnUnconfirmedTarget(session);
      return undefined;
    }
    return attempt.target === undefined ? fallback : { target: attempt.target, use: fallback.use };
  }

  function sessionCleanupTarget(session: UploadSession): CleanupTarget {
    if (session.uploadtarget != null) return { target: session.uploadtarget };
    const currentTarget = () => {
      const policy = policies.get(session.policy);
      return policy ? resolveStorageTarget(policy) : undefined;
    };
    const target = currentTarget();
    let confirmed = true;
    return {
      target,
      confirm: () => {
        if (confirmed && (target === undefined || currentTarget() !== target)) {
          confirmed = false;
          warnUnconfirmedTarget(session);
        }
        return confirmed;
      },
    };
  }

  function warnUnconfirmedTarget(session: UploadSession): void {
    logger?.warn('Upload cleanup deferred: its storage target could not be confirmed', {
      uploadSessionId: session.uploadSessionId,
      policy: session.policy,
    });
  }

  // An undefined target (a session without its policy) is storage's own
  // default: any name does here, since the lookup matches the key on any target.
  function attemptRef(key: string, target: StorageTargetName | undefined): string {
    return storageRef(target ?? resolveStorageTarget({}), key);
  }

  // 'claimed' while the file of an import an earlier version left unfinished
  // exists: the import is never finished, but the object can still be copied, so
  // it and the session row that records it both stay. It wins over a reference,
  // which may be to a copy under the same key on another target. 'referenced'
  // when a version or artifact uses the object: its file owns it.
  function objectUse(check: ReferenceCheck, key: string): 'referenced' | 'claimed' | 'unused' {
    const ref = attemptRef(key, check.target);
    if (check.use.claimed.has(ref)) return 'claimed';
    return check.use.referenced.has(ref) ? 'referenced' : 'unused';
  }

  // Deletes a proxy object a completion stitched that nothing uses (the
  // completion lost its claim, failed or was refused). It is kept when the
  // session's own publication or version uses it, when another file does (a
  // version or artifact, or an unfinished import, from before importObject
  // refused such keys), or when a read failure or a session from before
  // per-session keys leaves that in doubt. Returns whether it was deleted.
  async function deleteAttemptObject(session: UploadSession, attempt: StitchAttempt): Promise<boolean> {
    if (!ownsAttemptObjects(session)) return false;
    const check = await checkReferences([attempt], { target: stitchStorageTarget(attempt) }).catch(() => undefined);
    return check !== undefined && (await removeAttemptObject(session, attempt.key, check)) === 'deleted';
  }

  // Its stitched objects are its own even when its plain key is not (see
  // ownsFinalObject), so removeAttemptObject checks each key.
  function ownsAttemptObjects(session: UploadSession): boolean {
    return session.uploadMode === 'proxy' && !!storage.deleteObject && !!session.completionVersionId;
  }

  // Deletes one object `check` looked up, on the target it was checked on.
  // 'kept' when the object is not this cleanup's to delete, 'failed' when a
  // read or the delete failed, an unfinished import claims the object, or the
  // sweep could not confirm its target (it may be left behind unreferenced).
  async function removeAttemptObject(
    session: UploadSession,
    key: string,
    check: ReferenceCheck,
  ): Promise<'deleted' | 'kept' | 'failed'> {
    if (!ownsAttemptObjects(session) || !storage.deleteObject || !isUploadKey(key)) return 'kept';
    const use = objectUse(check, key);
    if (use !== 'unused') return use === 'claimed' || !isConfirmed(check) ? 'failed' : 'kept';
    try {
      const now = await readSession(session.uploadSessionId);
      if (now && recordedPublication(now)?.storageKey === key) return 'kept';
      const version = await db.findOne<{ storageKey: string }>({
        model: 'fileVersions',
        where: [{ field: 'versionId', operator: 'eq', value: session.completionVersionId }],
        namespace,
      });
      if (version?.storageKey === key) return 'kept';
      if (!isConfirmed(check)) return 'failed';
    } catch {
      return 'failed';
    }
    try {
      await storage.deleteObject({ key, target: check.target });
      return 'deleted';
    } catch (error) {
      if (isObjectAbsent(error, key)) return 'deleted';
      warnStitchDeleteFailed(session);
      return 'failed';
    }
  }

  function warnStitchDeleteFailed(session: UploadSession): void {
    logger?.warn('Stitched upload object was not deleted; the expiry sweep retries it', {
      uploadSessionId: session.uploadSessionId,
      policy: session.policy,
    });
  }

  // Whether the session's own final object is already in storage at its full
  // size: a multipart completion that finalized storage and then failed or
  // crashed before publishing left it (its multipart upload is consumed). The
  // key is the session's own (FILE-16), so no other upload wrote it.
  async function isStorageFinalized(session: UploadSession, target: StorageTargetName | undefined): Promise<boolean> {
    if (!storage.statObject) return false;
    try {
      const stat = await storage.statObject({ key: session.storageKey, target });
      return stat.size === session.size;
    } catch {
      return false;
    }
  }

  function isMissingStorageObject(error: unknown): boolean {
    return isNotFoundError(error, {
      names: ['NotFound', 'NoSuchKey'],
      statusCode: 404,
      stringCodes: ['STORAGE_NOT_FOUND', 'ENOENT'],
    });
  }

  function warnUploadFailure(message: string, requestId?: string, uploadSessionId?: string): void {
    try {
      void Promise.resolve(logger?.warn(message, { requestId, uploadSessionId })).catch(() => {});
    } catch {
      // Reporting an upload failure must preserve the original result.
    }
  }

  function sizeUnverified(message: string, requestId?: string, uploadSessionId?: string): errors.FileFnError {
    warnUploadFailure(message, requestId, uploadSessionId);
    return errors.storageStatUnavailable();
  }

  function missingProxyPart(requestId: string | undefined, uploadSessionId: string): errors.FileFnError {
    warnUploadFailure('Recorded upload parts are missing in storage', requestId, uploadSessionId);
    return errors.uploadIncomplete();
  }

  // Whether every recorded proxy part is still in storage. A failed stat
  // without a not-found signal is retryable and says nothing about the part.
  async function proxyPartsPresent(
    session: UploadSession,
    parts: Array<{ partNumber: number }>,
    target: StorageTargetName | undefined,
    requestId?: string,
  ): Promise<boolean> {
    if (!storage.statObject) return true;
    for (const part of parts) {
      try {
        await storage.statObject({ key: proxyPartKey(session.storageKey, part.partNumber), target });
      } catch (error) {
        if (isMissingStorageObject(error)) return false;
        throw sizeUnverified('Upload part storage stat failed', requestId, session.uploadSessionId);
      }
    }
    return true;
  }

  /**
   * What an idempotent `upload/init` replay reports about the session it found,
   * so a client reconciles instead of uploading again: `status`, plus the
   * `fileId` and `versionId` a completed session recorded itself, with
   * `versionConfirmed: true` when that version is still stored under its file
   * (see recordedVersionStored), so a write-only uploader settles without a
   * file read, and `versionConfirmed: false` when a file delete marked the
   * session by then (the delete won; the version is never confirmed). Left
   * out, the answer is unknown. A session
   * completed before completion versions were recorded reports neither: the
   * file's current version may belong to a later upload, so the client cannot
   * confirm the replay and keeps it provisional. A client treats 'expired' and
   * 'aborted' as final and starts again under a new key, so 'expired' is
   * reported only once expiry was recorded by a conditional
   * write, which no completion claim can follow (a claim also moves the row
   * from 'pending' or 'in_progress'). A session an earlier FileFn left partly
   * published is adopted and finished as a publication instead, before its
   * expiry as well as after it. Anything this
   * cannot settle reads 'in_progress': the client replays the same key.
   * An 'in_progress' session whose completion was already decided (a
   * 'completing' claim, or a 'publishing' row) adds `completionStarted: true`:
   * its parts are settled (an adopted earlier publication may have none left),
   * so the client sends no part and finishes it with the completion call.
   */
  async function replayedSessionState(found: UploadSession): Promise<{
    status: 'pending' | 'in_progress' | 'completed' | 'aborted' | 'expired';
    fileId?: string;
    versionId?: string;
    versionConfirmed?: boolean;
    completionStarted?: boolean;
  }> {
    let session: UploadSession | null = found;
    for (let attempt = 0; attempt < 4 && session; attempt += 1) {
      if (session.status === 'completed') {
        if (!session.fileId || !session.completionVersionId) return { status: 'completed' };
        const recorded = { status: 'completed' as const, fileId: session.fileId, versionId: session.completionVersionId };
        const stored = await recordedVersionStored(session);
        if (stored === 'unknown') return recorded;
        return { ...recorded, versionConfirmed: stored === 'confirmed' };
      }
      if (isRecordedExpiry(session)) return { status: 'expired' };
      if (isAbortedStatus(session.status)) return { status: 'aborted' };
      // 'publishing' and a live 'completing' claim hold a completion that is
      // still running; the session can finish even past its expiry. A stale
      // claim past the expiry is ended like any unfinished session below, so
      // the replay reaches a durable answer (a completion call agrees, see
      // expireSession).
      if (session.status === 'publishing' || (session.status === 'completing' && !isStaleClaim(session))) {
        return { status: 'in_progress', completionStarted: true };
      }
      // A session an earlier FileFn left partly published has its completion
      // decided before and after its expiry alike. An inconclusive adoption
      // (its object not confirmed in storage) sends no part either: the
      // completion call, which stays retryable, decides it. A failed read is
      // passed on, so the client retries the init.
      let adopted: UploadSession | null | undefined;
      try {
        adopted = await adoptLegacyPublication(session);
      } catch (error) {
        if (!isInconclusiveAdoption(error)) throw error;
        return { status: 'in_progress', completionStarted: true };
      }
      if (adopted !== undefined) {
        session = adopted;
        continue;
      }
      if (!isExpiredAt(session.expiresAt)) {
        if (session.status === 'pending') return { status: 'pending' };
        // A stale claim before the expiry: the next completion call takes it over.
        return session.status === 'completing' ? { status: 'in_progress', completionStarted: true } : { status: 'in_progress' };
      }
      const ended = await expireSession(session);
      if (ended.applied) return { status: 'expired' };
      session = ended.current;
    }
    return { status: 'in_progress' };
  }

  // Whether the version a completed session recorded is still stored under its
  // file: the session was not marked by a file delete, its version row exists
  // under that file, and the file row exists. The replay caller already proved
  // it owns the session (owner, tenant and payload hash), so this answer needs
  // no read permission on the file and discloses nothing beyond the session's
  // own recorded IDs. A file deleted since (even if its ID was reused) never
  // confirms: the version rows go with the file and version IDs are not reused.
  // The session is read again after the version and file rows: a file delete
  // marks the session (fileDeleted) before it removes those rows, so a mark
  // that lands during the row reads is seen here and the answer is 'deleted',
  // never 'confirmed'. 'unknown' (a read error, or rows missing without the
  // mark) confirms nothing either way.
  async function recordedVersionStored(session: UploadSession): Promise<'confirmed' | 'deleted' | 'unknown'> {
    if (isFileDeletedSession(session)) return 'deleted';
    try {
      const version = await db.findOne<{ versionId: string; fileId: string; generationId?: string | null }>({
        model: 'fileVersions',
        where: [{ field: 'versionId', operator: 'eq', value: session.completionVersionId! }],
        namespace,
      });
      const file =
        version && version.versionId === session.completionVersionId && version.fileId === session.fileId
          ? await findStoredFile(session.fileId!)
          : null;
      const now = await readSession(session.uploadSessionId);
      if (now && isFileDeletedSession(now)) return 'deleted';
      return now?.status === 'completed' && version && file && isVersionOfFile(file, version) ? 'confirmed' : 'unknown';
    } catch {
      // Unknown: the client falls back to reading the version back.
      return 'unknown';
    }
  }

  // Compare the claim so expiry cannot replace a decided publication.
  function expireSession(session: UploadSession) {
    return updateSessionIf(
      session.uploadSessionId,
      { status: session.status, completionClaim: session.completionClaim ?? null },
      EXPIRED_ADMISSION,
      (row) => isRecordedExpiry(row) && (row.completionClaim ?? null) === (session.completionClaim ?? null),
    );
  }

  // The result a completed session recorded.
  async function recordedResult(session: UploadSession): Promise<CompletedUpload> {
    if (session.fileId && session.completionVersionId) {
      return { uploadSessionId: session.uploadSessionId, fileId: session.fileId, versionId: session.completionVersionId };
    }
    // Sessions completed before completionVersionId was recorded.
    const file = session.fileId
      ? await db.findOne<{ fileId: string; currentVersionId: string }>({
          model: 'files',
          where: [{ field: 'fileId', operator: 'eq', value: session.fileId }],
          namespace,
        })
      : null;
    if (file) return { fileId: file.fileId, versionId: file.currentVersionId };
    throw errors.uploadAlreadyCompleted();
  }

  // The answer of a completion that lost its claim (taken over after the
  // completion timeout): the session's state as it is now. It deletes nothing.
  async function lostClaimResult(uploadSessionId: string, current?: UploadSession | null): Promise<CompletedUpload> {
    const session = current === undefined ? await readSession(uploadSessionId) : current;
    if (!session) throw errors.sessionNotFound();
    if (session.status === 'completed') return recordedResult(session);
    if (isRecordedExpiry(session)) throw errors.uploadExpired();
    if (isAbortedStatus(session.status)) throw errors.uploadAborted();
    throw errors.uploadCompletionInProgress();
  }

  // `uploadReleased`: its multipart upload was aborted, so the row stops
  // recording it and the expiry sweep does not abort it again.
  async function endSessionAborted(uploadSessionId: string, uploadReleased = false): Promise<void> {
    await db.deleteMany({
      model: 'uploadParts',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      namespace,
    });

    // Conditional: a zero-match write (the session was refused meanwhile) is a
    // no-op, so this uses the count-returning updateMany, never update.
    await db.updateMany({
      model: 'uploadSessions',
      where: [
        { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
        { field: 'status', operator: 'ne', value: 'refused' },
      ],
      data: { status: 'aborted', ...(uploadReleased ? { storageUploadId: null } : {}) },
      namespace,
    });
  }

  // Whether the session's key is its own (see deleteOwnUnpublishedObject), and storage can delete it.
  function ownsFinalObject(session: UploadSession): boolean {
    return !!storage.deleteObject && hasAllocatedStorageKey(session) && isUploadKey(session.storageKey);
  }

  // Deletes the session's own final object unless something may still use it:
  // any file version or artifact referencing the same storage target and key
  // keeps it (the session's own published version, or another file's version
  // that dedup pointed at it), and sessions from before per-session keys (no
  // pre-allocated versionId) may share a key. Callers only pass refused or
  // aborted sessions, which no completion can publish any more, so nothing can
  // newly reference the object while this runs.
  // Returns false when an unfinished import claims the object, or when the
  // delete failed, unless storage answered that this object is gone (an
  // ambiguous 404 keeps the record for a retry). `check` is the caller's
  // reference lookup over this session's own key; `wroteThere` says the
  // caller's completion itself wrote to its target.
  async function deleteOwnUnpublishedObject(session: UploadSession, check: ReferenceCheck, wroteThere = false): Promise<boolean> {
    if (!storage.deleteObject || !ownsFinalObject(session)) {
      return true;
    }
    // The lookup and delete must use the allocation target. For older rows,
    // recheck the policy unless this completion wrote to the checked target.
    const policy = policies.get(session.policy);
    const target = session.uploadtarget ?? (policy ? resolveStorageTarget(policy) : undefined);
    const matchesTarget = check.target !== undefined && check.target === target;
    if (!matchesTarget && (session.uploadtarget != null || !wroteThere)) return false;
    const use = objectUse(check, session.storageKey);
    if (use !== 'unused') return use === 'referenced';
    if (!isConfirmed(check)) return false;
    try {
      await storage.deleteObject({ key: session.storageKey, target: check.target });
      return true;
    } catch (error) {
      return isObjectAbsent(error, session.storageKey);
    }
  }

  // Ends a refused completion: the session is marked 'refused' while this
  // completion still holds it (a write conditional on its claim), so no
  // completion call can publish it (or let dedup share its object) any more,
  // and a completion whose claim was taken over refuses (and deletes) nothing.
  // Returns whether the refusal applied. The caller then deletes what the
  // session uploaded (deleteRefusedUploads). The refused session row stays until
  // the expiry sweep deletes it, which first deletes whatever is left; neither
  // an owner abort nor deleteFile touches it.
  async function fenceRefusedSession(uploadSessionId: string, claim: string, previous?: StitchClaim): Promise<boolean> {
    const fenced = await updateSessionIf(
      uploadSessionId,
      { status: 'completing', completionClaim: claim },
      { status: 'refused', ...previous },
      (row) => row.status === 'refused' && !isRecordedExpiry(row),
    );
    return fenced.applied;
  }

  function unusedStitches(session: UploadSession, publication = session.completionPublication): StitchAttempt[] {
    if (!publication) return [];
    const unusedKeys = publication.unusedKeys ?? [];
    const saved = new Map(claimStitches(session).map(({ key, target }) => [key, target]));
    const buckets = session.completionStitchBuckets;
    if (session.completionClaim === FILE_DELETED_CLAIM && buckets?.retakes) {
      // A publisher from before the column may have carried these keys into
      // its journal. Match its suffixed keys by nonce even after file deletion.
      const keys = new Set([publication.storageKey, ...unusedKeys]);
      for (const [nonce, target] of Object.entries(buckets.retakes)) {
        saved.set(stitchKey(session.storageKey, nonce), target);
      }
      if (buckets.plain && keys.has(stitchKey(session.storageKey, buckets.nonce))) {
        saved.set(session.storageKey, buckets.plain.target);
      }
    }
    return unusedKeys.map((key) => ({
      key,
      target: typeof key === 'string' && publication.unusedKeyTargets && Object.hasOwn(publication.unusedKeyTargets, key)
        ? publication.unusedKeyTargets[key]
        : saved.get(key),
    }));
  }

  // A saved key is the session's own when it is its plain key or a retake's.
  // Any other, such as a dedup target, belongs to another upload, and so does
  // one that a custom path made by adding that upload's version ID to this key.
  function ownsStitch(session: UploadSession, key: unknown): boolean {
    if (typeof key !== 'string') return false;
    if (key === session.storageKey) return ownsFinalObject(session);
    const prefix = stitchKey(session.storageKey, '');
    return key.startsWith(prefix) && !containsFileFnVersionId(key.slice(prefix.length));
  }

  // The saved stitches that are the session's own. The others are kept and counted.
  function ownStitches(session: UploadSession, saved: StitchAttempt[]): StitchAttempt[] {
    const own = saved.filter(({ key }) => ownsStitch(session, key));
    if (own.length < saved.length) {
      const olderUpload = !hasAllocatedStorageKey(session) && saved.some(({ key }) => key === session.storageKey);
      logger?.warn(olderUpload
        ? 'Saved stitches kept: an older upload may have left an unused object'
        : 'Saved stitches kept: their keys are not confirmed as this upload\'s own', {
        uploadSessionId: session.uploadSessionId, keptKeys: saved.length - own.length,
      });
    }
    return own;
  }

  // What a refused proxy publication can leave: its own plain key and retakes.
  function refusedStitches(session: UploadSession): StitchAttempt[] {
    const publication = recordedPublication(session);
    const attempts = new Map<string, StitchAttempt>();
    // A refused legacy retake can have left a plain object at the policy target.
    if (ownsFinalObject(session) && session.completionClaim) attempts.set(session.storageKey, { key: session.storageKey });
    if (publication) {
      attempts.set(publication.storageKey, { key: publication.storageKey });
      for (const attempt of unusedStitches(session, publication)) attempts.set(attempt.key, attempt);
    }
    for (const attempt of claimStitches(session)) {
      if (attempt.target !== undefined || !attempts.has(attempt.key)) attempts.set(attempt.key, attempt);
    }
    return [...attempts.values()].filter(({ key }) => ownsStitch(session, key));
  }

  // Deletes each object from the bucket it was checked on, except those
  // a version or artifact uses (their file owns them) and those
  // whose keys can still be imported (see `isUploadKey`). Returns
  // false when an unfinished import claims one, or when a delete failed, unless
  // storage answered that the object is gone.
  async function deleteUnreferenced(
    session: UploadSession, attempts: StitchAttempt[], fallback: ReferenceCheck,
    { canRetry = true, removedKeys }: { canRetry?: boolean; removedKeys?: Set<string> } = {},
  ): Promise<boolean> {
    if (!storage.deleteObject) return true;
    let resolved = true;
    for (const attempt of attempts) {
      const { key } = attempt;
      if (!isUploadKey(key)) continue;
      const check = stitchCheck(session, attempt, fallback);
      if (!check || !isConfirmed(check)) {
        resolved = false;
        continue;
      }
      const use = objectUse(check, key);
      if (use !== 'unused') {
        if (use === 'claimed') resolved = false;
        continue;
      }
      try {
        await storage.deleteObject({ key, target: check.target });
      } catch (error) {
        if (!isObjectAbsent(error, key)) {
          if (session.uploadMode === 'proxy') {
            if (!canRetry) {
              logger?.warn('Unused stitched upload object remains in storage', {
                uploadSessionId: session.uploadSessionId, policy: session.policy, key,
              });
            } else {
              warnStitchDeleteFailed(session);
            }
          }
          resolved = false;
          continue;
        }
      }
      removedKeys?.add(key);
    }
    return resolved;
  }

  // Deletes what a refused session uploaded: its proxy part objects, its own
  // final object and its retake objects (never a key dedup pointed it at),
  // after one reference lookup for all of them. Its part rows are dropped once
  // every delete succeeded; the refused row, whose claim and publication record
  // the objects, stays for the expiry sweep, which retries the rest.
  async function deleteRefusedUploads(session: UploadSession, completionCleanup?: CleanupTarget): Promise<void> {
    const fallback = completionCleanup ?? sessionCleanupTarget(session);
    const proxy = session.uploadMode === 'proxy';
    // Only an early refusal has not read its parts through the completion route.
    const partsTarget = proxy && !completionCleanup ? sessionCleanupTarget(session) : undefined;
    const partsDeleted = (!partsTarget || isConfirmed(partsTarget)) && await deleteProxyTempPartObjects(session, partsTarget);
    const attempts = proxy ? refusedStitches(session) : [{ key: session.storageKey }];
    const check = await checkReferences(attempts, fallback);
    const deleted = proxy
      ? await deleteUnreferenced(session, attempts, check)
      : await deleteOwnUnpublishedObject(session, check, completionCleanup !== undefined);
    if (partsDeleted && deleted && (!partsTarget || isConfirmed(partsTarget))) {
      await db.deleteMany({
        model: 'uploadParts',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
        namespace,
      });
    }
  }

  // Returns whether the session's multipart upload was aborted.
  async function abortStorageUpload(session: UploadSession): Promise<boolean> {
    if (!storage.abortMultipartUpload || !session.storageUploadId) return false;
    const cleanup = sessionCleanupTarget(session);
    if (!isConfirmed(cleanup)) return false;
    try {
      if (!getStorageCapabilities(storage, cleanup.target).multipart) return false;
      await storage.abortMultipartUpload({ key: session.storageKey, target: cleanup.target, uploadId: session.storageUploadId });
      return isConfirmed(cleanup);
    } catch {
      // Left to the expiry sweep, which keeps the row until storage confirms.
      return false;
    }
  }

  // Aborts the session's storage upload, deletes its proxy part objects and the
  // object its last claim stitched (released unpublished, see releaseClaim), and
  // ends it as aborted; a refused session is ended by fenceRefusedSession instead.
  async function discardSessionUpload(session: UploadSession, fallback: CleanupTarget): Promise<void> {
    const uploadReleased = await abortStorageUpload(session);
    await deleteProxyTempPartObjects(session);
    await deleteClaimStitch(session, fallback);
    await endSessionAborted(session.uploadSessionId, uploadReleased);
  }

  // Deletes the objects the session's claims stitched, for a session no
  // completion can publish any more (aborted), except those a version or
  // artifact uses: their file owns them. Returns false when an unfinished
  // import claims one, or a read or a delete failed: the session row, which
  // records them, is then kept for the sweep.
  // The sweep supplies the shared lookup. Otherwise check every recorded bucket
  // in one lookup before deleting any of this session's stitches.
  async function deleteClaimStitch(session: UploadSession, fallback: CleanupTarget, use?: StorageRefUse): Promise<boolean> {
    if (!session.completionClaim || !ownsAttemptObjects(session)) return true;
    const attempts = claimStitches(session);
    const check = use ? { ...fallback, use } : await checkReferences(attempts, fallback).catch(() => undefined);
    if (!check) return false;
    let allDeleted = true;
    for (const attempt of attempts) {
      const attemptCheck = stitchCheck(session, attempt, check);
      if (!attemptCheck || (await removeAttemptObject(session, attempt.key, attemptCheck)) === 'failed') allDeleted = false;
    }
    return allDeleted;
  }

  // A session an earlier FileFn (before the publication record) left partly
  // published: its file points at its version, but the session never reached
  // 'completed' (its version row may be missing). It is moved to 'publishing' with
  // the publication rebuilt from what was written, its base being its own
  // version (so its file is never moved off a later version), and finished
  // like any publication: never admitted (quota, parts), released, aborted or
  // expired again. Returns undefined for any other session, else the session
  // as it is now (adopted, or moved on first by another call). The sweep's
  // `getStorageTarget` answers undefined for a target it cannot confirm.
  async function adoptLegacyPublication(
    session: UploadSession,
    getStorageTarget: () => string | undefined = () => sessionStorageTarget(session),
  ): Promise<UploadSession | null | undefined> {
    const versionId = session.completionVersionId;
    if (
      !versionId ||
      recordedPublication(session) ||
      session.status === 'publishing' ||
      session.status === 'completed' ||
      isAbortedStatus(session.status)
    ) {
      return undefined;
    }
    const version = await db.findOne<{ fileId: string; storageKey: string; checksumSha256Base64?: string | null }>({
      model: 'fileVersions',
      where: [{ field: 'versionId', operator: 'eq', value: versionId }],
      namespace,
    });
    const fileId = session.fileId ?? version?.fileId;
    if (!fileId) return undefined;
    if ((await findStoredFile(fileId))?.currentVersionId !== versionId) return undefined;
    // Without its version row, the version's bytes are the session's own
    // object, which an earlier FileFn's dedup may have deleted before it
    // created the file. Unless that object is confirmed in storage at its full
    // size, the session stays as it is (no completion, effects, abort or
    // expiry): a 409 to its callers, and the sweep checks it again.
    let storageTarget: string | undefined;
    if (!version) {
      const target = getStorageTarget();
      const hasPolicy = policies.get(session.policy) !== undefined;
      if (target === undefined || !(await isStorageFinalized(session, target))) {
        throw errors.uploadCompletionInProgress();
      }
      if (hasPolicy || session.uploadtarget != null) storageTarget = target;
    }
    const file = await findMarkedFile(fileId);
    const claim = revisedClaim(session.completionClaim ?? null);
    const adopted: Partial<UploadSession> = {
      status: 'publishing',
      fileId,
      completionClaim: claim,
      completionPublication: {
        versionId,
        storageKey: version?.storageKey ?? session.storageKey,
        ...(storageTarget !== undefined ? { storageTarget } : {}),
        checksumSha256Base64: version?.checksumSha256Base64 ?? null,
        baseVersionId: versionId,
        baseGenerationId: (file?.currentVersionId === versionId && file.generationId) || null,
        unusedKeys: [],
      },
    };
    const moved = await updateSessionIf(
      session.uploadSessionId,
      { status: session.status, completionClaim: session.completionClaim ?? null },
      adopted,
      (row) => row.status === 'publishing' && row.completionClaim === claim,
    );
    return moved.applied ? { ...session, ...adopted } : moved.current;
  }

  const findStoredFile = (fileId: string) => db.findOne<StoredFile>({
    model: 'files',
    where: [{ field: 'fileId', operator: 'eq', value: fileId }],
    namespace,
  });

  // The file as stored, first given a legacy mark when it has none, so every
  // replacement records which file it replaces.
  async function findMarkedFile(fileId: string): Promise<StoredFile | null> {
    const file = await findStoredFile(fileId);
    if (!file || file.generationId) return file;
    // Another writer may mark the file first: the row read back decides.
    let failure: unknown;
    try {
      await db.update({
        model: 'files',
        where: [
          { field: 'fileId', operator: 'eq', value: fileId },
          { field: 'generationId', operator: 'eq', value: null },
        ],
        data: { generationId: generateFileGenerationId(true) },
        namespace,
      });
    } catch (error) {
      failure = error;
    }
    const marked = await findStoredFile(fileId);
    if (failure !== undefined && marked && !marked.generationId) throw failure;
    return marked;
  }

  // A publication never goes on without the mark of its file.
  async function requireMarkedFile(fileId: string): Promise<StoredFile | null> {
    const file = await findMarkedFile(fileId);
    if (file && !file.generationId) throw new Error(`Conditional generation update of file ${fileId} did not apply`);
    return file;
  }

  // A late publisher may leave its own rows after refusal or deletion.
  // A replacement only owns its version, and a live file must keep the
  // version it points at (including when an older worker already applied it).
  // With `versionMark`, only a version row carrying that mark is removed.
  async function deletePublicationRows(
    fileId: string, publication: CompletionPublication, versionMark?: string | null,
  ): Promise<void> {
    const { versionId, createdGenerationId, priorCreationGenerationIds, fileDeleted } = publication;
    // A replacement without a recorded mark may have been the file's current
    // version before a later upload, so its version stays while its file exists.
    if (!fileDeleted && publication.baseVersionId !== null && !publication.baseGenerationId && await findStoredFile(fileId)) return;
    const currentVersionWhere: WhereClause[] = [
      { field: 'fileId', operator: 'eq', value: fileId },
      { field: 'currentVersionId', operator: 'eq', value: versionId },
    ];
    const creationMarks = [...(priorCreationGenerationIds ?? [])];
    if (createdGenerationId) creationMarks.push(createdGenerationId);
    if (creationMarks.length || fileDeleted) {
      await db.deleteMany({
        model: 'files',
        where: creationMarks.length
          ? [...currentVersionWhere, { field: 'generationId', operator: 'in', value: creationMarks }]
          : currentVersionWhere,
        namespace,
      });
    }
    if (createdGenerationId || (!fileDeleted && publication.baseVersionId === null)) {
      // An older worker can leave a late unmarked insert after deletion or
      // refusal. For refusal, require its origin too: an applied replacement
      // can be current on a live legacy file without having created it.
      const where: WhereClause[] = [...currentVersionWhere, { field: 'generationId', operator: 'eq', value: null }];
      if (!fileDeleted) where.push({ field: 'originVersionId', operator: 'eq', value: versionId });
      await db.deleteMany({ model: 'files', where, namespace });
    }
    if (await db.findOne({ model: 'files', where: currentVersionWhere, namespace })) return;
    const versionWhere: WhereClause[] = [{ field: 'versionId', operator: 'eq', value: versionId }];
    if (versionMark) versionWhere.push({ field: 'generationId', operator: 'eq', value: versionMark });
    await db.deleteMany({ model: 'fileVersions', where: versionWhere, namespace });
  }

  // Finishes a 'publishing' session, whichever completion call runs it (the
  // one that moved it there, or any later call of the session, also after
  // that one stalled or crashed). Every step is idempotent, so calls may
  // overlap: the version row (unique versionId) and the file pointing at it,
  // then 'completed', which one call wins (it alone runs the effects, see
  // finishCompletedSession). A call writes a row only while it still holds the
  // publication as it read it (its claim's revision, see revisedClaim), so a
  // call another one moved on writes nothing; a write already in flight then is
  // checked afterwards and removed again (see undoAfterDelete). A replacement
  // inserts its version first and then moves the file from the recorded base
  // version (compare-and-set), so the file never points at a missing version
  // and a call that resumes late never moves it back; a file another writer
  // moved on meanwhile keeps that writer's version, and this one stays in its
  // history. A new file is created first, recording this version as its origin
  // (files.originVersionId, never changed afterwards), the unique
  // `files.fileId` deciding between rivals. A file this publication created
  // and a later upload replaced meanwhile keeps that upload's version: this
  // one joins its history. No version joins a file another principal created:
  // a rival's file is written only with the caller's write permission (the base
  // is recorded again, under a new revision), otherwise the session is refused.
  // Database steps only; the caller holds the fileId key.
  async function rollForward(session: UploadSession, ctx: FileProviderContext): Promise<PublishOutcome> {
    const { uploadSessionId } = session;
    const fileId = session.fileId!;
    const findFile = () => findStoredFile(fileId);
    // A failed read of the session is retried before it fails the call.
    const readNow = async (): Promise<UploadSession | null> => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await readSession(uploadSessionId);
        } catch (err) {
          if (attempt >= 3) throw err;
        }
      }
    };
    for (;;) {
      let publication = session.completionPublication!;
      let claim = session.completionClaim ?? null;
      const { versionId, baseVersionId, baseGenerationId, createdGenerationId, fileCreationAttempted, fileCreationConfirmed } = publication;
      const findOwnVersion = () => db.findOne<{ fileId: string; storageKey: string; generationId?: string | null }>({
        model: 'fileVersions',
        where: [{ field: 'versionId', operator: 'eq', value: versionId }],
        namespace,
      });
      // Before each row write: the session still holds the publication as
      // this call read it. Otherwise the call goes on from the session as it
      // is now (see publishSession).
      const assertHeld = async (): Promise<void> => {
        const now = await readNow();
        if (now?.status !== 'publishing' || now.completionClaim !== claim) throw new PublicationMoved(now);
      };
      const revise = (target: Partial<UploadSession>) => updateSessionIf(
        uploadSessionId,
        { status: 'publishing', completionClaim: claim },
        target,
        (row) => row.status === (target.status ?? 'publishing') && row.completionClaim === target.completionClaim,
      );
      const withPublication = (record: CompletionPublication) => ({
        completionClaim: revisedClaim(claim),
        completionPublication: record,
      });
      const savePublication = async (record: CompletionPublication) => {
        const change = withPublication(record);
        const next = await revise(change);
        if (!next.applied) throw new PublicationMoved(next.current);
        claim = change.completionClaim;
        publication = record;
        session = { ...session, ...change };
      };
      // True means this call inserted the row. Null means it belongs to
      // another generation and must not become the file's current version.
      const ensureVersion = async (generationId: string): Promise<boolean | null> => {
        let existing = await findOwnVersion();
        if (!existing) {
          await assertHeld();
          try {
            await db.create({
              model: 'fileVersions',
              data: {
                versionId,
                fileId,
                generationId,
                storageKey: publication.storageKey,
                storageTarget: publication.storageTarget ?? null,
                mimeType: session.mimeType,
                size: session.size,
                checksumSha256Base64: publication.checksumSha256Base64,
                tenantId: session.tenantId,
                createdAt: new Date().toISOString(),
              },
              namespace,
            });
            return true;
          } catch (err) {
            // Another call of this session inserted it first.
            existing = await findOwnVersion();
            if (!existing) throw err;
          }
        }
        if (existing.generationId == null) {
          // An old worker can also leave the version unmarked. The file and
          // this upload's unique version ID identify the row to repair.
          await assertHeld();
          await db.updateMany({
            model: 'fileVersions', namespace,
            where: [
              { field: 'versionId', operator: 'eq', value: versionId },
              { field: 'fileId', operator: 'eq', value: fileId },
              { field: 'generationId', operator: 'eq', value: null },
            ],
            data: { generationId },
          });
          existing = await findOwnVersion();
          if (existing?.generationId == null) {
            throw new Error(`Conditional generation update of version ${versionId} did not apply`);
          }
        }
        return existing.generationId === generationId ? false : null;
      };
      const createFile = async (generationId: string, writer: Pick<Adapter, 'create'> = db): Promise<void> => {
        const now = new Date().toISOString();
        await writer.create({
          model: 'files',
          data: {
            fileId,
            generationId,
            currentVersionId: versionId,
            originVersionId: versionId,
            ownerId: session.ownerId,
            tenantId: session.tenantId,
            visibility: policies.get(session.policy)?.visibility || 'private',
            policy: session.policy,
            mimeType: session.mimeType,
            size: session.size,
            name: session.fileName,
            metadata: session.metadata ?? {},
            createdAt: now,
            updatedAt: now,
          },
          namespace,
        });
      };
      // A write in flight while another call completed the session and the
      // file was deleted since (deleteFile marks the completed session first),
      // or refused the publication (a rival's file, deleted since, was in the
      // way), creates a row nothing may keep. A row this call created is
      // checked against the session and removed again; one left by a call that
      // stopped in between (or whose check failed) is removed by the expiry
      // sweep, which keeps the record of both cases.
      const undoAfterDelete = async (created: boolean): Promise<UploadSession | null | undefined> => {
        if (!created) return undefined;
        const now = await readNow();
        // A session gone meanwhile was refused (or aborted) and swept: no
        // publishing or completed session is ever deleted.
        if (now && now.status !== 'refused' && !now.completionPublication?.fileDeleted) return undefined;
        await deletePublicationRows(fileId, { ...publication, fileDeleted: now?.completionPublication?.fileDeleted });
        return now;
      };

      let file = await findFile();
      const refuse = (): Partial<UploadSession> => ({
        status: 'refused',
        completionClaim: revisedClaim(claim),
        // An older server's sweep deletes the file whose current version this
        // record names, and may make the version current at any time, so the
        // record of a refused replacement never names it.
        ...(baseVersionId !== null && { completionPublication: { ...publication, versionId: '' } }),
      });
      const targetRival = async () => {
        const rival = await requireMarkedFile(fileId);
        if (rival && !(await canWriteFileNow(fileId, ctx))) return refuse();
        return withPublication({
          ...publication, baseVersionId: rival?.currentVersionId ?? null, baseGenerationId: rival?.generationId ?? null,
        });
      };
      let rewrite: Partial<UploadSession> | undefined;
      // A replacement finishes only on the file whose mark it recorded. One
      // without a mark is an older server's: a version row alone does not tie
      // it to this file, so it finishes only when its version is already current.
      const baseChanged = baseVersionId !== null && (baseGenerationId
        ? file?.generationId !== baseGenerationId
        : file?.currentVersionId !== versionId);
      const ownFileChanged = fileCreationConfirmed && (!file || file.generationId !== createdGenerationId);
      const ownInsert = file?.currentVersionId === versionId || file?.originVersionId === versionId;
      const unrelatedPriorInsert = !ownInsert && file?.generationId
        && publication.priorCreationGenerationIds?.includes(file.generationId);
      if (baseChanged || ownFileChanged || unrelatedPriorInsert) {
        // A reused file ID (and possibly reused import version ID) cannot
        // carry a replacement decided for the earlier row.
        rewrite = refuse();
      } else if (!file) {
        // An empty read after an ambiguous insert can mean its row was deleted.
        // A later insert gets its own mark, and cleanup still knows the old one.
        const generationId = fileCreationAttempted ? generateFileGenerationId() : (createdGenerationId ?? generateFileGenerationId());
        const reservation = { ...publication, createdGenerationId: generationId };
        if (fileCreationAttempted && createdGenerationId) {
          reservation.priorCreationGenerationIds = [...(publication.priorCreationGenerationIds ?? []), createdGenerationId];
        }
        // Across processes, a transaction can prove that a first insert
        // which did not confirm also did not create a row. Keep the durable
        // attempt marker for adapters without that guarantee.
        const canCreateAtomically = !fileCreationAttempted && db.capabilities?.schema?.constraints === true
          && db.capabilities.transactions.supported;
        let usingTransaction = canCreateAtomically;
        let inserting = false;
        try {
          if (canCreateAtomically) {
            const change = withPublication({ ...reservation, fileCreationConfirmed: true });
            let enteredTransaction = false;
            try {
              usingTransaction = await db.transaction(async (tx) => {
                enteredTransaction = true;
                // A wrapper may enforce uniqueness only on its own writes.
                if (!tx.capabilities.schema.constraints) return false;
                const sessionWhere: WhereClause[] = [
                  { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
                  { field: 'status', operator: 'eq', value: 'publishing' },
                ];
                await tx.updateMany({
                  model: 'uploadSessions',
                  where: [...sessionWhere, { field: 'completionClaim', operator: 'eq', value: claim }],
                  data: change,
                  namespace,
                });
                const saved = await tx.findOne({
                  model: 'uploadSessions',
                  where: [...sessionWhere, { field: 'completionClaim', operator: 'eq', value: change.completionClaim }],
                  namespace,
                });
                if (!saved) throw new Error('Upload publication claim changed during file creation');
                inserting = true;
                await createFile(generationId, tx);
                return true;
              });
            } catch (error) {
              // Some drivers advertise transactions but reject starting one.
              if (enteredTransaction) throw error;
              usingTransaction = false;
            }
            if (usingTransaction) {
              session = { ...session, ...change };
              continue;
            }
          }
          await savePublication({ ...reservation, fileCreationAttempted: true });
          await assertHeld();
          inserting = true;
          await createFile(generationId);
        } catch (error) {
          if (usingTransaction) await assertHeld();
          if (!inserting) throw error;
          file = await findFile();
          if (file?.generationId !== generationId) {
            const duplicate = isDuplicateKeyError(error);
            if (!file || !duplicate) {
              // An empty read can also follow a committed insert and a
              // delete. Only a definite first insert loss can clear the fence.
              if (duplicate && !fileCreationAttempted && !usingTransaction) await savePublication(reservation);
              throw error;
            }
            if (file.currentVersionId === versionId || file.originVersionId === versionId) continue;
            rewrite = fileCreationAttempted ? refuse() : await targetRival();
          }
        }
        if (!rewrite) {
          const undone = await undoAfterDelete(true);
          if (undone !== undefined) return { kind: 'other', current: undone };
          await savePublication({ ...publication, fileCreationConfirmed: true });
          continue;
        }
      } else if (baseVersionId === null && !fileCreationConfirmed && !ownInsert) {
        // A rival can win before our insert begins. Once the insert starts,
        // a different row could also be a recreation after our insert landed.
        rewrite = fileCreationAttempted ? refuse() : await targetRival();
      } else {
        const { generationId } = file;
        if (!generationId) {
          // An older server wrote this upload's version into the file: mark it
          // before the version.
          await assertHeld();
          await requireMarkedFile(fileId);
          continue;
        }
        if (baseVersionId === null && !fileCreationConfirmed) {
          // Another worker's insert can win after this journal reserved a
          // new mark. Keep the winning mark and cover late inserts for cleanup.
          const confirmed: CompletionPublication = { ...publication, createdGenerationId: generationId, fileCreationConfirmed: true };
          if (createdGenerationId && createdGenerationId !== generationId) {
            const attempted = new Set([...(publication.priorCreationGenerationIds ?? []), createdGenerationId]);
            attempted.delete(generationId);
            confirmed.priorCreationGenerationIds = [...attempted];
          }
          await savePublication(confirmed);
          continue;
        }
        const created = await ensureVersion(generationId);
        if (created === null && file.currentVersionId === versionId) {
          throw new Error('Current upload version has a different file generation');
        }
        if (created === null) rewrite = refuse();
        const undone = await undoAfterDelete(created === true);
        if (undone !== undefined) return { kind: 'other', current: undone };
        if (!rewrite && file.currentVersionId === baseVersionId && file.currentVersionId !== versionId) {
          await assertHeld();
          if (!matchesFileGeneration(null, generationId)) {
            // An older server published the current version without a mark. It
            // belongs to this file only while current, so mark it first.
            await db.updateMany({
              model: 'fileVersions',
              where: [
                { field: 'versionId', operator: 'eq', value: baseVersionId },
                { field: 'fileId', operator: 'eq', value: fileId },
                { field: 'generationId', operator: 'eq', value: null },
              ],
              data: { generationId },
              namespace,
            });
          }
          // Compare-and-set. A write that matched nothing (another writer
          // moved the file first) throws or returns nothing on some adapters:
          // the row read back decides, and a failed write of an unchanged row
          // rethrows.
          let failure: unknown;
          try {
            const moved = await db.update<unknown>({
              model: 'files',
              where: [
                { field: 'fileId', operator: 'eq', value: fileId },
                { field: 'currentVersionId', operator: 'eq', value: baseVersionId },
                { field: 'generationId', operator: 'eq', value: generationId },
              ],
              data: {
                currentVersionId: versionId,
                size: session.size,
                mimeType: session.mimeType,
                metadata: session.metadata ?? {},
                updatedAt: new Date().toISOString(),
              },
              namespace,
            });
            if (moved) continue;
          } catch (err) {
            failure = err;
          }
          const current = await findFile();
          if (current?.currentVersionId === baseVersionId && current.generationId === generationId) {
            throw failure ?? new Error(`Conditional update of file ${fileId} did not apply`);
          }
          continue;
        }
      }

      // A version insert could have been in flight across a delete. It used
      // the old mark, and must not finalize or emit effects for the new row.
      const published = rewrite ? undefined : await findFile();
      if (!rewrite && (!published || published.generationId !== file?.generationId)) rewrite = refuse();

      if (rewrite) {
        // Under a new revision, so a call still holding the decision it
        // replaces (even one rewritten within the same millisecond) writes
        // nothing more; then the row as written decides.
        const target = rewrite;
        const next = await revise(target);
        if (next.applied && target.status === 'refused') {
          await deletePublicationRows(fileId, publication);
          return { kind: 'refused', session };
        }
        const current = next.applied ? await readNow() : next.current;
        if (current?.status !== 'publishing') return { kind: 'other', current };
        session = current;
        continue;
      }

      // Calls finishing one publication share its claim, so the one that
      // completes it is told by a token of its own. The version's object is
      // read first: nothing may fail between completing the session and its
      // effects.
      const ownVersion = await findOwnVersion();
      const storageKey = ownVersion?.storageKey || publication.storageKey;
      // The account the completion charges, fixed now from the published
      // file's owner (the session owner when this upload created it), so the
      // charge never depends on a later lookup the file may be deleted under.
      const quotaAccount: QuotaAccount = published?.ownerId
        ? quotaAccountOf(published.ownerId, published.tenantId)
        : sessionQuotaAccount(session);
      const generation = published && ownVersion?.fileId === fileId &&
        hasSameGeneration(ownVersion, published)
        ? fileVersionGeneration(published, ownVersion)
        : null;
      const finishedBy = randomBytes(6).toString('hex');
      const finished = await updateSessionIf(
        uploadSessionId,
        { status: 'publishing', completionClaim: claim },
        { status: 'completed', completionVersionId: versionId, completionPublication: { ...publication, finishedBy } },
        (row) => row.status === 'completed' && row.completionPublication?.finishedBy === finishedBy,
      );
      if (finished.applied) return { kind: 'completed', versionId, storageKey, quotaAccount, generation };
      if (finished.current?.status !== 'publishing') return { kind: 'other', current: finished.current };
      session = finished.current;
    }
  }

  // Finishes a 'publishing' session (rollForward, under the fileId key) and,
  // in the call that completed it, runs the completion's effects. The expiry
  // sweep passes `cleanUp: false`: it deletes the objects itself, after its one
  // reference lookup.
  async function publishSession(
    session: UploadSession,
    ctx: FileProviderContext,
    { cleanUp = true, completionCleanup }: { cleanUp?: boolean; completionCleanup?: CleanupTarget } = {},
  ): Promise<CompletedUpload> {
    const fileId = session.fileId!;
    const publication = session.completionPublication!;
    const outcome = await runSerialized(
      fileCommitLock.fileKey(fileId),
      async (): Promise<PublishOutcome> => {
        for (let current = session; ;) {
          try {
            return await rollForward(current, ctx);
          } catch (err) {
            if (!(err instanceof PublicationMoved)) {
              // Some database errors include the SQL and its bound values.
              if (err instanceof Error) {
                if ('query' in err || 'params' in err) throw new Error('Upload publication database operation failed');
                const { error } = redactSecrets({ error: err.message });
                if (typeof error === 'string' && error !== err.message) throw new Error(error);
              }
              throw err;
            }
            if (err.current?.status !== 'publishing') return { kind: 'other', current: err.current };
            current = err.current;
          }
        }
      },
      { ...fileKeyOptions(session), keepWaiting: true },
    );
    if (outcome.kind === 'other') return lostClaimResult(session.uploadSessionId, outcome.current);
    if (outcome.kind === 'refused') {
      if (cleanUp) await deleteRefusedUploads(outcome.session, completionCleanup);
      throw errors.forbidden({ fileId, operation: 'replace' });
    }
    await finishCompletedSession(session, fileId, publication, outcome.storageKey, outcome.quotaAccount, outcome.generation, ctx, cleanUp, completionCleanup);
    return { uploadSessionId: session.uploadSessionId, fileId, versionId: outcome.versionId };
  }

  // The session's file when it exists and was not written by this session
  // itself (a files row pointing at the session's own version, as the write
  // checks at completion also treat it); otherwise null.
  async function rivalFile(session: UploadSession): Promise<{ ownerId: string; tenantId?: string | null } | null> {
    const file = await db.findOne<{ currentVersionId: string; ownerId: string; tenantId?: string | null }>({
      model: 'files',
      where: [{ field: 'fileId', operator: 'eq', value: session.fileId! }],
      namespace,
    });
    if (!file) return null;
    return session.completionVersionId && file.currentVersionId === session.completionVersionId ? null : file;
  }

  // Whether a quota account is the caller's own (same principal and tenant).
  function isCallersAccount(account: QuotaAccount, ctx: FileProviderContext): boolean {
    return (account.principalId || 'anonymous') === (ctx.principalId || 'anonymous') && (account.tenantId || null) === (ctx.tenantId || null);
  }

  // A session's own account: the owner and tenant it was created for.
  function sessionQuotaAccount(session: Pick<UploadSession, 'ownerId' | 'tenantId'>): QuotaAccount {
    return quotaAccountOf(session.ownerId, session.tenantId);
  }

  // The quota provider's account for an owner: the reserved owner 'anonymous'
  // (or none) is the provider's unset principal, as anonymous uploads have
  // always been checked and charged.
  function quotaAccountOf(ownerId: string | null | undefined, tenantId: string | null | undefined): QuotaAccount {
    return {
      principalId: ownerId && ownerId !== 'anonymous' ? ownerId : undefined,
      tenantId: tenantId ?? undefined,
    };
  }

  // The effects of a completion, run once by the call that completed the
  // session: usage, the file:uploaded event and processing. Cleanup runs after
  // the usage and the event. For uploads with parts, a failed delete keeps
  // the part rows so the expiry sweep can finish the cleanup.
  async function finishCompletedSession(
    session: UploadSession,
    fileId: string,
    publication: CompletionPublication,
    storageKey: string,
    quotaAccount: QuotaAccount,
    generation: ReturnType<typeof fileVersionGeneration> | null,
    ctx: FileProviderContext,
    cleanUp: boolean,
    completionCleanup: CleanupTarget | undefined,
  ): Promise<void> {
    const { uploadSessionId } = session;
    const { versionId } = publication;
    if (quota) {
      await quota.recordUsage({ ...quotaAccount, bytes: session.size });
    }

    events.emit('file:uploaded', createFileUploadedEvent({
      fileId,
      versionId,
      fileName: session.fileName,
      size: session.size,
      mimeType: session.mimeType,
      ownerId: session.ownerId,
      tenantId: session.tenantId || undefined,
    }, ctx.requestId));

    logger?.info('Upload session completed', { uploadSessionId, fileId, versionId, requestId: ctx.requestId });

    let unused: StitchAttempt[] = [];
    let objectsCleaned = false;
    try {
      if (cleanUp) {
        unused = ownStitches(session, unusedStitches(session, publication).filter(({ key }) => key !== storageKey));
        // The first proxy attempt on its allocated key wrote only its own
        // object. Other attempts may have older stitches to check.
        const wroteOwnObject = completionCleanup !== undefined && session.uploadMode === 'proxy' &&
          hasAllocatedStorageKey(session) &&
          !!session.completionClaim && stitchClaim(session).kind !== 'retake';
        const fallback = completionCleanup ?? sessionCleanupTarget(session);
        const check = await checkReferences(wroteOwnObject ? [] : unused, fallback);
        objectsCleaned = await deleteCompletedUploadObjects(session, unused, check);
        if (objectsCleaned) await deleteCompletedPartRows(uploadSessionId);
      }
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (session.totalParts > 0) {
        logger?.warn('Upload session cleanup failed; the expiry sweep retries it', { uploadSessionId, error });
      } else {
        const keys = objectsCleaned ? [] : unused.map(({ key }) => key);
        logger?.warn(keys.length
          ? 'Upload session cleanup failed; unused stitched objects remain in storage'
          : 'Upload session cleanup failed', { uploadSessionId, keys, error });
      }
    }

    if (processingService) {
      try {
        await triggerStoredProcessing(processingService, {
          fileId,
          versionId,
          storageKey,
          mimeType: session.mimeType,
          size: session.size,
          fileName: session.fileName,
          tenantId: session.tenantId || undefined,
        }, ctx, generation);
      } catch (error) {
        // The upload is published already: a missing target is reported as
        // failed processing and does not fail its completion.
        if (!(error instanceof errors.FileFnError) || error.code !== errors.ErrorCodes.STORAGE_TARGET_NOT_CONFIGURED) throw error;
        emitIsolated(events, logger, 'processing.failed', { requestId: ctx.requestId, fileId, versionId, error: error.message });
      }
    }
  }

  // Reports whether both the part objects and unused stitches are resolved.
  // The caller keeps the part rows after a failed delete, an unfinished
  // import or an unconfirmed target so the sweep can find the session again.
  async function deleteCompletedUploadObjects(
    session: UploadSession, unused: StitchAttempt[], check: ReferenceCheck, partsTarget?: CleanupTarget,
  ): Promise<boolean> {
    // Outside the sweep the part objects are deleted where the policy says now,
    // not on the target the completion wrote its object to.
    const partsDeleted = (!partsTarget || isConfirmed(partsTarget)) && await deleteProxyTempPartObjects(session, partsTarget);
    const unusedDeleted = await deleteUnreferenced(session, unused, check, { canRetry: session.totalParts > 0 });
    // Recheck even after a delete fails so a moved policy is logged.
    return (!partsTarget || isConfirmed(partsTarget)) && partsDeleted && unusedDeleted;
  }

  async function deleteCompletedPartRows(uploadSessionId: string): Promise<void> {
    await db.deleteMany({
      model: 'uploadParts',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      namespace,
    });
  }

  const service = {
    assertSessionAccess(session: UploadSession, ctx: FileProviderContext, uploadSessionToken?: string): void {
      // Every session row records its owner. A row without one is refused rather
      // than treated as open to every caller.
      if (!session.ownerId) {
        throw errors.forbidden();
      }

      if (!isAnonymousSession(session)) {
        if (!ctx.principalId || ctx.principalId !== session.ownerId) {
          throw errors.forbidden();
        }

        // An empty tenant is stored as null (createSession), so it compares as absent.
        const sessionTenant = session.tenantId || null;
        const callerTenant = ctx.tenantId || null;
        if (sessionTenant !== callerTenant) {
          throw errors.forbidden();
        }

        return;
      }

      if (!uploadSessionToken) {
        throw errors.sessionTokenRequired();
      }

      if (!session.uploadSessionTokenHash) {
        throw errors.sessionTokenRequired();
      }

      if (hashUploadSessionToken(uploadSessionToken) !== session.uploadSessionTokenHash) {
        throw errors.sessionTokenInvalid();
      }
    },

    async createSession(input: CreateSessionInput, ctx: FileProviderContext, options: CreateSessionOptions = {}): Promise<{
      uploadSessionId: string;
      uploadMode: string;
      chunkSizeBytes: number;
      totalParts: number;
      expiresAt: string;
      warnings: string[];
      uploadSessionToken?: string;
      /** Set only on an idempotent replay; see replayedSessionState. */
      status?: 'pending' | 'in_progress' | 'completed' | 'aborted' | 'expired';
      fileId?: string;
      versionId?: string;
      versionConfirmed?: boolean;
      completionStarted?: boolean;
    }> {
      const warnings: string[] = [];
      // The route passes the JSON body through unchanged, so check every field
      // against the contract before it reaches storage keys, quota or the DB.
      // Read each field once (accessors included, never a spread) before any
      // caller hook such as metadata.toJSON runs, then validate and use that
      // same snapshot, with metadata replaced by its checked plain copy.
      // Metadata is read last and lazily (once), so the scalar fields are
      // checked before any metadata accessor or hook runs; a metadata accessor
      // that throws is an invalid request.
      const source = input;
      let metadataRead = false;
      let metadataValue: unknown;
      const readField = <K extends keyof CreateSessionInput>(field: K): CreateSessionInput[K] => {
        try {
          return source[field];
        } catch {
          throw errors.invalidRequest(`${String(field)} could not be read`, { field });
        }
      };
      const fields = {
        policy: readField('policy'),
        fileName: readField('fileName'),
        size: readField('size'),
        mimeType: readField('mimeType'),
        fileId: readField('fileId'),
        idempotencyKey: readField('idempotencyKey'),
        get metadata(): unknown {
          if (!metadataRead) {
            metadataRead = true;
            try {
              metadataValue = source.metadata;
            } catch {
              throw errors.invalidRequest('metadata could not be read', { field: 'metadata' });
            }
          }
          return metadataValue;
        },
      };
      const checked = assertValidUploadInit(fields as unknown as UploadInitInput, { fingerprinted: !isAnonymousContext(ctx) });
      const checkedMetadataJson = checked.metadataJson;
      input = {
        policy: fields.policy,
        fileName: fields.fileName,
        size: fields.size,
        mimeType: fields.mimeType,
        fileId: fields.fileId,
        idempotencyKey: fields.idempotencyKey,
        ...(checked.metadata !== undefined ? { metadata: checked.metadata } : {}),
      };
      const requestedFileId = parseRequestedFileId(input.fileId as unknown);

      // Check idempotency. The stored key is scoped to the caller (owner and
      // tenant), so one caller's key never finds or blocks another caller's
      // session.
      // Anonymous callers get no idempotency: they all share one scope, and a
      // replay could only return the session without its token (which only
      // the creator holds), dead-ending the client's retry. A retry instead
      // gets a fresh session and token; the abandoned one expires.
      let scopedIdempotencyKey = input.idempotencyKey && !isAnonymousContext(ctx)
        ? scopeIdempotencyKey(input.idempotencyKey, ctx)
        : null;
      const expectedHash = hashPayload(input, { principalId: ctx.principalId, tenantId: ctx.tenantId }, checkedMetadataJson);
      const requestKey = input.idempotencyKey;
      // What the session holding the key gives this call: its replay, 'absent'
      // when no session holds it, or 'unkeyed' when this call gets a fresh
      // session without the key (a pre-0.5 client, see below). A different
      // payload under the key is idempotencyConflict.
      const isKeyInFlight = (error: unknown) =>
        error instanceof errors.FileFnError && error.code === errors.ErrorCodes.UPLOAD_COMPLETION_IN_PROGRESS;
      const keyInFlight = () =>
        new errors.FileFnError(errors.ErrorCodes.UPLOAD_COMPLETION_IN_PROGRESS, 'Another init with this idempotency key is still running; retry the init later', 409, { retryable: true });
      // Writes `data` only while the session is still pending admission.
      // Return the row after the write, never infer its state
      // from the write's result: an adapter that reselects the row with the
      // original condition throws or returns nothing for a write that landed.
      const updateKeyIf = async (
        uploadSessionId: string,
        data: Partial<UploadSession>,
        unused = false,
      ) => {
        try {
          await db.update<UploadSession | null | undefined>({
            model: 'uploadSessions',
            where: [
              { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
              { field: 'admission', operator: 'eq', value: PENDING_ADMISSION },
              // `unused`: only while no upload or completion has touched it.
              ...(unused
                ? [
                    { field: 'status', operator: 'eq' as const, value: 'pending' },
                    { field: 'completionClaim', operator: 'eq' as const, value: null },
                  ]
                : []),
            ],
            data,
            namespace,
          });
        } catch {
          // Decided by the row below.
        }
        return readSession(uploadSessionId);
      };
      // Unkeys a session pending admission that no upload or completion has
      // touched, and aborts it so a completion that read it earlier cannot
      // claim it (its claim is conditional on the status it read), and expires
      // it now for the sweep. One that was touched stays keyed: a 0.7
      // server may have given it to a retry (it ignores the admission mark).
      const withdrawKey = async (uploadSessionId: string) => {
        const row = await updateKeyIf(
          uploadSessionId,
          { status: 'aborted', scopedIdempotencyKey: null, idempotencyKey: null, idempotencyPayloadHash: null, admission: null, expiresAt: new Date(Date.now() - 1).toISOString() },
          true,
        );
        return !row?.scopedIdempotencyKey && !row?.idempotencyKey;
      };
      const touched = (row: UploadSession) => row.status !== 'pending' || row.completionClaim != null;
      const isCallers = (row: UploadSession) =>
        row.ownerId === ctx.principalId && (row.tenantId || null) === (ctx.tenantId || null);
      const rowsWith = async (field: 'scopedIdempotencyKey' | 'idempotencyKey', key: string) =>
        (await db.findMany<UploadSession>({
          model: 'uploadSessions',
          where: [{ field, operator: 'eq', value: key }],
          namespace,
        })).filter((row) => row[field] === key);
      // The sessions holding the scoped `key`: admitted, or pending admission.
      // Once none in its own column is admitted, also the caller's sessions a
      // 0.7 or 0.8 server stored it for in `idempotencyKey`. Another caller's
      // row there is a raw key that happens to equal it, never this key.
      const holdersOf = async (key: string) => {
        const holders = await rowsWith('scopedIdempotencyKey', key);
        if (holders.some((row) => row.admission !== PENDING_ADMISSION)) return holders;
        return [...holders, ...(await rowsWith('idempotencyKey', key)).filter(isCallers)];
      };
      const holdsKey = (row: UploadSession | null, key: string) =>
        row?.scopedIdempotencyKey === key || row?.idempotencyKey === key;
      const admittedUnder = (current: UploadSession | null, key: string): current is UploadSession =>
        holdsKey(current, key) && current?.admission !== PENDING_ADMISSION;
      // One arbitration admits a session, whether its own init admits it
      // (admitOwnKey) or a later init recovers an abandoned key (here): a
      // pending session is admitted only by a write conditional on still being
      // pending, made after a read in which it was the key's sole holder. Of
      // two sessions admitted that way, each would have been inserted after
      // the other's read, so one key never has two. A rival is removed only by
      // withdrawing it (the same condition), never by admitting over it.
      const recoverKey = async (key: string, holders: UploadSession[]) => {
        // Only the caller's own sessions are admitted or withdrawn here. A 0.7
        // server ignores the mark and may have given a pending session to a
        // retry: one that an upload or completion touched is the candidate at
        // once; otherwise, once every holder is abandoned (past
        // SERIALIZED_WAIT_TIMEOUT_MS), the oldest. Anything else is in flight.
        if (!holders.every(isCallers)) throw keyInFlight();
        const used = holders.filter(touched);
        const abandoned = holders.every((row) => Date.now() - Date.parse(row.createdAt) >= SERIALIZED_WAIT_TIMEOUT_MS);
        if (used.length > 1 || (used.length === 0 && !abandoned)) throw keyInFlight();
        const [candidate] = used.length === 1
          ? used
          : [...holders].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uploadSessionId.localeCompare(b.uploadSessionId));
        for (const rival of holders) {
          if (rival !== candidate && !(await withdrawKey(rival.uploadSessionId))) throw keyInFlight();
        }
        const now = await holdersOf(key);
        if (now.length !== 1 || now[0].uploadSessionId !== candidate.uploadSessionId) throw keyInFlight();
        const admitted = await updateKeyIf(candidate.uploadSessionId, { admission: null });
        if (!admittedUnder(admitted, key)) throw keyInFlight();
        return admitted;
      };
      const replayOfKey = async (key: string, own?: string) => {
        const holders = await holdersOf(key);
        // Only an admitted session is given back. One still pending admission
        // is this init's own, or another init's (see recoverKey).
        if (holders.some((row) => row.uploadSessionId === own && row.admission === PENDING_ADMISSION)) return 'own' as const;
        const admitted = holders.filter((row) => row.admission !== PENDING_ADMISSION);
        if (admitted.length > 1) throw keyInFlight();
        let existing: UploadSession | null = admitted[0] ?? (holders.length > 0 ? await recoverKey(key, holders) : null);
        // The scoped value names its caller, so another caller's row under it
        // is corrupt: refused, never replayed.
        if (existing && !isCallers(existing)) throw errors.idempotencyConflict();
        if (!existing && requestKey) {
          // A session created before keys were scoped (0.6 and earlier) stores
          // the raw key, whatever its shape; it is this caller's only if owner
          // and tenant match. Those servers wrote no admission, so a pending
          // row holds a 0.8 server's scoped value instead.
          const legacy = await db.findOne<UploadSession>({
            model: 'uploadSessions',
            where: [{ field: 'idempotencyKey', operator: 'eq', value: requestKey }],
            namespace,
          });
          if (
            legacy &&
            // Exactly the key sent (a case-insensitive column could match another).
            legacy.idempotencyKey === requestKey &&
            legacy.admission !== PENDING_ADMISSION &&
            isCallers(legacy)
          ) {
            existing = legacy;
          }
        }

        if (!existing) return 'absent' as const;
        const found = existing;
        const sameRequest = found.idempotencyPayloadHash === expectedHash;
        if (!sameRequest && !options.legacyBodyKey) {
          throw errors.idempotencyConflict();
        }
        const state = sameRequest ? await replayedSessionState(found) : undefined;
        if (!state) return 'unkeyed' as const;
        const replayed = (totalParts: number) => ({
          uploadSessionId: found.uploadSessionId,
          uploadMode: found.uploadMode,
          chunkSizeBytes: found.chunkSizeBytes,
          totalParts,
          expiresAt: found.expiresAt,
          warnings: [] as string[],
          ...state,
        });
        if (!options.legacyBodyKey) {
          if (state.versionConfirmed === false && options.httpReplay) throw errors.uploadAlreadyCompleted();
          return replayed(found.totalParts);
        }
        // A pre-0.5 client (key in the body only) reads none of the replay
        // fields and signs parts 1..totalParts before its completion call. A
        // decided completion is given back with no part to sign, so that call
        // returns or finishes the one publication; a session it can still
        // upload to is given back as it is. Anything else (it ended without
        // publishing) gets a fresh session without the key, as before the body
        // key was honored; the key's session is left as it is.
        // A completed row that recorded no version of its own is refused: its
        // completion would answer with the file's current version, which may
        // be a later upload's.
        if (state.status === 'completed' && !state.versionId) throw errors.uploadAlreadyCompleted();
        if (state.status === 'completed' || (state.status === 'in_progress' && state.completionStarted)) return replayed(0);
        if (!isExpiredAt(found.expiresAt) && resumableByLegacyClient(state)) return replayed(found.totalParts);
        return 'unkeyed' as const;
      };
      if (scopedIdempotencyKey) {
        const found = await replayOfKey(scopedIdempotencyKey);
        if (typeof found === 'object') return found;
        if (found === 'unkeyed') scopedIdempotencyKey = null;
      }

      // Validate policy
      const policy = policies.get(input.policy);
      if (!policy) {
        throw errors.policyNotFound(input.policy);
      }

      // Validate constraints
      if (policy.contentTypes && policy.contentTypes.length > 0) {
        if (!policy.contentTypes.some((pattern) => matchesContentType(pattern, input.mimeType))) {
          throw errors.policyContentTypeNotAllowed(input.policy, input.mimeType);
        }
      }

      if (policy.maxSizeBytes !== undefined && input.size > policy.maxSizeBytes) {
        throw errors.policyMaxSizeExceeded(input.policy, policy.maxSizeBytes, input.size);
      }

      // A client-chosen ID that names an existing file needs write permission on
      // it. A new ID is accepted without reserving anything: the first completion
      // that inserts the `files` row owns the file (see completeSession).
      if (requestedFileId && fileWriteChecker) {
        const canWrite = await fileWriteChecker.canWriteFile(requestedFileId, ctx);
        if (!canWrite) {
          throw errors.forbidden({ fileId: requestedFileId, operation: 'replace' });
        }
      }
      // The session records which file it replaces, or that there was none.
      const target = requestedFileId ? await findMarkedFile(requestedFileId) : null;

      // Check quota. One read of the file gives the account (an existing
      // file's owner, else the caller); if the file appeared since the write
      // check and the caller can't write it, a refusal reports no usage.
      if (quota) {
        const existing = requestedFileId
          ? await db.findOne<{ ownerId: string; tenantId?: string | null }>({
              model: 'files',
              where: [{ field: 'fileId', operator: 'eq', value: requestedFileId }],
              namespace,
            })
          : null;
        // A file that appeared since the write check above is checked again
        // before its owner's quota is looked at: a caller who can't write it
        // learns nothing (no usage, limit or warning) about that owner.
        if (existing && requestedFileId && !(await canWriteFileNow(requestedFileId, ctx))) {
          throw errors.forbidden({ fileId: requestedFileId, operation: 'replace' });
        }
        const account: QuotaAccount = existing
          ? quotaAccountOf(existing.ownerId, existing.tenantId)
          : quotaAccountOf(ctx.principalId, ctx.tenantId);
        const quotaResult = await quota.checkQuota({ ...account, requestedBytes: input.size });

        if (!quotaResult.allowed) {
          recordQuotaDenial(metrics);
          // Another account's usage and limit (a file owner's) are not the caller's to see.
          throw isCallersAccount(account, ctx)
            ? errors.quotaExceeded(quotaResult.current, quotaResult.limit, input.size)
            : errors.ownerQuotaExceeded(input.size);
        }

        if (quotaResult.warning && isCallersAccount(account, ctx)) {
          warnings.push(quotaResult.warning);
        }
      }

      const storageTarget = resolveStorageTarget(policy);
      const uploadMode = selectUploadMode(storageTarget);
      const chunkSizeBytes = defaultChunkSizeBytes;
      const totalParts = computeTotalParts(input.size, chunkSizeBytes);
      // At most 10,000 parts (the S3-compatible multipart limit), which also
      // bounds part cleanup.
      if (totalParts > MAX_UPLOAD_PARTS) {
        throw errors.invalidRequest(`size needs more than ${MAX_UPLOAD_PARTS} parts of ${chunkSizeBytes} bytes`, {
          field: 'size',
          maxParts: MAX_UPLOAD_PARTS,
        });
      }
      // Completion verifies the stored size with statObject; refuse before any
      // upload starts rather than after storage was finalized.
      if (typeof storage.statObject !== 'function') {
        recordUploadFailure(metrics, 'size_unverified');
        throw sizeUnverified('Upload storage adapter does not implement statObject', ctx.requestId);
      }
      const uploadSessionId = generateId();
      // Set again when the session is inserted, so time spent waiting for
      // another init of the key never shortens this session's upload window.
      let now = new Date();
      let expiresAt = new Date(now.getTime() + uploadSessionTtlSeconds * 1000).toISOString();
      const fileId = requestedFileId ?? generateFileFnId('file');
      // The version this session will publish is fixed here, so its storage key is
      // the one object key no other session can write.
      const versionId = generateFileFnId('ver');
      const storageKey = computeStoragePath(policy, {
        fileName: input.fileName,
        principalId: ctx.principalId,
        tenantId: ctx.tenantId,
        fileId,
        versionId,
      });

      // A key with a `.`/`..` segment, a backslash or a control character could
      // resolve onto another file's object on adapters that normalize paths.
      // Default keys are built from sanitized segments; this also covers a
      // policy's own storagePath.
      const unsafeReason = unsafeStorageKeyReason(storageKey);
      if (unsafeReason) {
        throw errors.invalidRequest('The storage key for this upload is not safe', {
          policy: input.policy,
          reason: unsafeReason,
        });
      }

      // The key must contain this session's whole versionId. Every session gets a
      // fresh random versionId, so two sessions can then never share a key (or the
      // `<key>.partN` proxy part keys derived from it). A storagePath that drops or
      // shortens versionId is refused before any storage upload or session row.
      if (!storageKey.includes(versionId)) {
        throw errors.storagePathNotPerVersion(input.policy);
      }

      let storageUploadId: string | null = null;
      let uploadSessionToken: string | undefined;
      let uploadSessionTokenHash: string | null = null;

      if (isAnonymousContext(ctx)) {
        uploadSessionToken = generateUploadSessionToken();
        uploadSessionTokenHash = hashUploadSessionToken(uploadSessionToken);
      }

      // Create multipart upload only for multipart mode.
      const allocateStorage = async () => {
        if (uploadMode === 'multipart-signed-url' && storage.createMultipartUpload) {
          const result = await storage.createMultipartUpload({
            key: storageKey,
            target: storageTarget,
            contentType: input.mimeType,
          });
          storageUploadId = result.uploadId;
        }
      };

      // Save session
      const insertSession = (scopedKey: string | null) => {
        now = new Date();
        expiresAt = new Date(now.getTime() + uploadSessionTtlSeconds * 1000).toISOString();
        return insertRow(scopedKey);
      };
      const insertRow = (scopedKey: string | null) => db.create({
        model: 'uploadSessions',
        data: {
          uploadSessionId,
          status: 'pending',
          policy: input.policy,
          fileId,
          fileName: input.fileName,
          mimeType: input.mimeType,
          size: input.size,
          uploadMode,
          chunkSizeBytes,
          totalParts,
          storageKey,
          storageUploadId,
          uploadtarget: storageUploadId === null ? null : storageTarget,
          // Pre-allocated version ID; read as a result only once status is 'completed'.
          completionVersionId: versionId,
          // Never claimed; the first completion claims it conditional on null.
          completionClaim: null,
          completionPublication: {
            targetAtInit: true,
            versionId,
            storageKey,
            checksumSha256Base64: null,
            baseVersionId: target?.currentVersionId ?? null,
            baseGenerationId: target?.generationId ?? null,
            unusedKeys: [],
          } satisfies CompletionPublication,
          ownerId: ctx.principalId || 'anonymous',
          tenantId: ctx.tenantId || null,
          metadata: input.metadata ?? {},
          scopedIdempotencyKey: scopedKey,
          // Holds only the keys of earlier servers' rows.
          idempotencyKey: null,
          idempotencyPayloadHash: scopedKey ? expectedHash : null,
          // Pending until admitOwnKey; an unkeyed session leaves the field unset.
          ...(scopedKey ? { admission: PENDING_ADMISSION } : {}),
          // Only the hash is kept; the token is returned once, below.
          uploadSessionToken: null,
          uploadSessionTokenHash,
          expiresAt,
          createdAt: now.toISOString(),
        },
        namespace,
      });
      // Releases the multipart upload of an init whose key another process
      // admitted (only an insert across processes can lose after allocating).
      // When the abort fails, the upload is kept in an unkeyed session row
      // that nobody holds, so the expiry sweep can try again; a failure to write
      // that row propagates. Storage without abortMultipartUpload relies on
      // its provider's lifecycle rule for incomplete multipart uploads.
      const releaseUnusedStorage = async () => {
        if (!storageUploadId || !storage.abortMultipartUpload) return;
        try {
          await storage.abortMultipartUpload({ key: storageKey, target: storageTarget, uploadId: storageUploadId });
          return;
        } catch {
          // Kept for the sweep below.
        }
        await insertSession(null);
      };
      // Whether the key is held, and none of its rows is this init's own.
      const insertLostTo = async (key: string) => {
        const holders = await holdersOf(key).catch(() => null);
        return !!holders && holders.length > 0 && holders.every((row) => row.uploadSessionId !== uploadSessionId);
      };
      // An adapter's unique-constraint claim does not prove the store enforces
      // the key (a generated schema may lack the index), so a keyed session is
      // inserted pending admission and admitted by the arbitration recoverKey
      // describes: while it is the key's sole holder. One that finds another
      // holder withdraws its own key and gets a retryable refusal (two that
      // see each other both give way), unless a recovering init admitted it
      // meanwhile: then it is the key's session, given back as a replay (a
      // retry may have used it since), never as a fresh session.
      const admitOwnKey = async (key: string) => {
        const holders = await holdersOf(key);
        const asReplay = async () => {
          const recovered = await replayOfKey(key);
          if (typeof recovered === 'object' && recovered.uploadSessionId === uploadSessionId) return recovered;
          throw keyInFlight();
        };
        if (holders.length === 1 && holders[0].uploadSessionId === uploadSessionId) {
          const row = await updateKeyIf(uploadSessionId, { admission: null });
          if (admittedUnder(row, key) && row.idempotencyPayloadHash === expectedHash) {
            return touched(row) || isExpiredAt(row.expiresAt) ? asReplay() : undefined;
          }
          // A 0.7 worker may already have returned this pending session.
          if (holdsKey(row, key) && row?.admission === PENDING_ADMISSION) throw keyInFlight();
        }
        if (await withdrawKey(uploadSessionId)) throw keyInFlight();
        return asReplay();
      };
      if (!scopedIdempotencyKey) {
        await allocateStorage();
        await insertSession(null);
      } else {
        // The key is admitted once. Inits of one key take turns in this
        // process, each checking the key again in its turn before it allocates
        // storage and inserts. Across processes the unique key column decides:
        // the init that lost the insert reads the session that won and releases
        // its own allocation. An identical init gets the admitted session, a
        // different payload idempotencyConflict. A turn is taken over after
        // SERIALIZED_WAIT_TIMEOUT_MS only where the unique column still decides;
        // otherwise a waiter gets a retryable refusal.
        const key = scopedIdempotencyKey;
        let admitted: Exclude<Awaited<ReturnType<typeof replayOfKey>>, 'absent' | 'unkeyed' | 'own'> | 'inserted';
        try {
          // One turn per key in one store (the adapter the host passed), whichever wrapper it came through.
          admitted = await runSerialized(`init\u0000${fileCommitLock.storeScope}\u0000${key}`, async () => {
            const found = await replayOfKey(key);
            if (typeof found === 'object') return found;
            await allocateStorage();
            if (found === 'unkeyed') {
              await insertSession(null);
              return 'inserted' as const;
            }
            let after: Awaited<ReturnType<typeof replayOfKey>>;
            try {
              await insertSession(key);
            } catch (error) {
              try {
                after = await replayOfKey(key, uploadSessionId);
              } catch (rereadError) {
                // Its insert failed: the allocation is unused when the key is
                // another's, admitted or in flight. Any other failure (a
                // completed session whose file was deleted, a failed read)
                // releases it only once the key is confirmed to be held by
                // other sessions alone: an insert that reported an error may
                // have committed, and its session completed since.
                if (isIdempotencyConflict(rereadError) || isKeyInFlight(rereadError) || (await insertLostTo(key))) {
                  await releaseUnusedStorage();
                }
                throw rereadError;
              }
              if (after === 'absent') throw error;
              if (after === 'unkeyed') {
                await insertSession(null);
                return 'inserted' as const;
              }
              // An insert that reported an error but committed is this call's
              // own session: pending, or already admitted by a recovering init
              // (given back as its replay, its upload kept).
              if (after !== 'own' && after.uploadSessionId === uploadSessionId) return after;
              if (after !== 'own') {
                await releaseUnusedStorage();
                return after;
              }
            }
            return (await admitOwnKey(key)) ?? ('inserted' as const);
          }, { evictableAt: uniqueConstraints ? 0 : undefined });
        } catch (error) {
          if (error instanceof errors.FileFnError && error.code === errors.ErrorCodes.UPLOAD_COMPLETION_IN_PROGRESS) {
            throw new errors.FileFnError(error.code, 'Another init with this idempotency key is still running; retry the init later', 409, { retryable: true });
          }
          throw error;
        }
        if (admitted !== 'inserted') return admitted;
      }

      events.emit('upload.started', createUploadStartedEvent({
        uploadSessionId,
        fileName: input.fileName,
        size: input.size,
        mimeType: input.mimeType,
        policy: input.policy,
        principalId: ctx.principalId,
        tenantId: ctx.tenantId,
      }, ctx.requestId));

      logger?.info('Upload session created', {
        uploadSessionId,
        requestId: ctx.requestId,
        fileName: input.fileName,
        size: input.size,
        uploadMode,
        fileId,
      });

      return { uploadSessionId, uploadMode, chunkSizeBytes, totalParts, expiresAt, warnings, uploadSessionToken };
    },

    async getSessionStatus(uploadSessionId: string, ctx: FileProviderContext, uploadSessionToken?: string): Promise<{
      uploadSessionId: string;
      fileId?: string;
      status: string;
      totalParts: number;
      recordedParts: number[];
      uploadedParts: number[];
      chunkSizeBytes: number;
      fileSize: number;
      expiresAt: string;
      completionStarted?: boolean;
    }> {
      let session = await db.findOne<UploadSession>({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        namespace,
      });

      if (!session) {
        throw errors.sessionNotFound();
      }

      this.assertSessionAccess(session, ctx, uploadSessionToken);

      // A session an earlier FileFn left partly published has its completion
      // decided, before its expiry as well as after it: it takes no part. An
      // inconclusive adoption (its object not confirmed in storage) reports
      // the same, so no part work reopens; the completion call (still
      // retryable) decides it. A failed read is passed on.
      let adoptionInconclusive = false;
      if (!isRecordedExpiry(session) && (session.status === 'pending' || session.status === 'in_progress' || (session.status === 'completing' && isStaleClaim(session)))) {
        let adopted: UploadSession | null | undefined;
        try {
          adopted = await adoptLegacyPublication(session);
        } catch (error) {
          if (!isInconclusiveAdoption(error)) throw error;
          adoptionInconclusive = true;
        }
        if (adopted === null) throw errors.sessionNotFound();
        if (adopted) session = adopted;
      }

      const parts = await db.findMany<{ partNumber: number }>({
        model: 'uploadParts',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        select: ['partNumber'],
        namespace,
      });

      const recordedParts = parts.map(p => p.partNumber).sort((a, b) => a - b);

      return {
        uploadSessionId,
        fileId: session.fileId ?? undefined,
        status: isRecordedExpiry(session) ? 'expired' : session.status === 'refused' ? 'aborted'
          : session.status === 'completing' || session.status === 'publishing' || adoptionInconclusive ? 'in_progress' : session.status,
        totalParts: session.totalParts,
        recordedParts,
        uploadedParts: recordedParts,
        chunkSizeBytes: session.chunkSizeBytes,
        fileSize: session.size,
        expiresAt: session.expiresAt,
        // Its completion was decided: no part is sent any more, only the completion call.
        ...(session.status === 'completing' || session.status === 'publishing' || adoptionInconclusive ? { completionStarted: true } : {}),
      };
    },

    async signPart(uploadSessionId: string, partNumber: number, contentLength: number, ctx: FileProviderContext, uploadSessionToken?: string): Promise<{
      url: string;
      headers?: Record<string, string>;
      expiresAt: string;
    }> {
      const session = await db.findOne<UploadSession>({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        namespace,
      });

      if (!session) throw errors.sessionNotFound();
      this.assertSessionAccess(session, ctx, uploadSessionToken);
      // A session an earlier FileFn left partly published has its completion
      // decided (before its expiry as well as after it): no part is signed for
      // it, nor while that is inconclusive (adoption throws
      // uploadCompletionInProgress). The row adoption hands back (adopted, or
      // moved on by another call) answers as on entry.
      if (!isRecordedExpiry(session) && (session.status === 'pending' || session.status === 'in_progress')) {
        const adopted = await adoptLegacyPublication(session);
        if (adopted === null) throw errors.sessionNotFound();
        if (adopted) {
          assertSessionTakesParts(adopted);
          throw errors.uploadCompletionInProgress();
        }
      }
      assertSessionTakesParts(session);
      // Init refuses more than 10,000 parts; a session created before that
      // keeps its declared part range (cleanup of its unrecorded parts stops
      // at the cap).
      if (partNumber < 1 || partNumber > session.totalParts) throw errors.invalidPartNumber();
      const partLimit = maxPartBytes(session, partNumber);
      if (!Number.isSafeInteger(contentLength) || contentLength < 1) {
        throw errors.invalidRequest('contentLength must be a positive integer', { field: 'contentLength' });
      }
      if (contentLength > partLimit) {
        throw errors.partTooLarge(partNumber, partLimit);
      }

      if (session.uploadMode === 'proxy') {
        // Return URL to the proxy PUT endpoint
        // The client will PUT to this URL
        // We assume the router is mounted at root or handled correctly by client
        // Returning a relative path that the client SDK resolves against baseUrl
        return {
          url: `/upload/${uploadSessionId}/parts/${partNumber}`,
          headers: {
            'content-type': session.mimeType === 'application/octet-stream' ? 'application/octet-stream' : session.mimeType
          },
          expiresAt: session.expiresAt
        };
      }

      if (!storage.signMultipartUploadPartUrl) {
        throw errors.noSupportedUploadMode();
      }

      const policy = policies.get(session.policy);
      const result = await storage.signMultipartUploadPartUrl({
        key: session.storageKey,
        target: session.uploadtarget ?? (policy ? resolveStorageTarget(policy) : undefined),
        uploadId: session.storageUploadId!,
        partNumber,
        expiresInSeconds: signedUrlTtlSeconds,
        constraints: { contentLength },
      });

      // The session may have stopped taking parts while the URL was signed
      // (aborted, expired, claimed or completed meanwhile): read it again and
      // discard the URL with the error the request would have got had it
      // started after that change. The URL is not revoked at storage: it
      // expires after signedUrlTtlSeconds, and the abort or expiry cleanup
      // that ended the session aborts its multipart upload.
      const current = await readSession(uploadSessionId);
      if (!current) throw errors.sessionNotFound();
      assertSessionTakesParts(current);

      const expiresAt = new Date(Date.now() + signedUrlTtlSeconds * 1000).toISOString();

      logger?.info('Upload part signed', {
        uploadSessionId,
        partNumber,
        requestId: ctx.requestId,
      });

      return { url: result.url, headers: result.headers, expiresAt };
    },

    async uploadPartBytes(uploadSessionId: string, partNumber: number, body: ReadableStream | Blob | Buffer, contentLength: number, ctx: FileProviderContext, uploadSessionToken?: string): Promise<{ etag: string; size: number }> {
      const session = await db.findOne<UploadSession>({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        namespace,
      });

      if (!session) throw errors.sessionNotFound();
      this.assertSessionAccess(session, ctx, uploadSessionToken);
      assertSessionTakesParts(session);
      // Init refuses more than 10,000 parts; a session created before that
      // keeps its declared part range (cleanup of its unrecorded parts stops
      // at the cap).
      if (partNumber < 1 || partNumber > session.totalParts) throw errors.invalidPartNumber();
      if (session.uploadMode !== 'proxy') throw errors.noSupportedUploadMode();
      // Counted while streaming: the declared Content-Length is only an early refusal.
      const partLimit = maxPartBytes(session, partNumber);
      if (Number.isFinite(contentLength) && contentLength > partLimit) {
        throw errors.partTooLarge(partNumber, partLimit);
      }

      const existingPart = await db.findOne<{ etag: string; size: number }>({
        model: 'uploadParts',
        where: [
          { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
          { field: 'partNumber', operator: 'eq', value: partNumber },
        ],
        namespace,
      });

      if (existingPart) {
        const hasher = createHash('sha256');
        let incomingSize = 0;
        await forEachBodyChunk(body, (chunk) => {
          incomingSize += chunk.byteLength;
          if (incomingSize > partLimit) throw errors.partTooLarge(partNumber, partLimit);
          hasher.update(chunk);
        });

        const incomingEtag = `proxy-sha256-${hasher.digest('hex')}`;
        if (existingPart.etag === incomingEtag && existingPart.size === incomingSize) {
          return { etag: incomingEtag, size: incomingSize };
        }

        throw errors.partConflict(uploadSessionId, partNumber);
      }

      const partKey = proxyPartKey(session.storageKey, partNumber);
      const storageTarget = policies.get(session.policy) ? resolveStorageTarget(policies.get(session.policy)!) : undefined;

      if (!storage.openUploadStream) {
        throw new Error('Storage adapter does not support streaming upload required for proxy mode');
      }

      const writeStream = await storage.openUploadStream({
        key: partKey,
        target: storageTarget,
        contentType: session.mimeType
      });

      const hasher = createHash('sha256');
      let size = 0;
      const writer = writeStream.getWriter();
      try {
        await forEachBodyChunk(body, async (chunk) => {
          size += chunk.byteLength;
          if (size > partLimit) throw errors.partTooLarge(partNumber, partLimit);
          hasher.update(chunk);
          await writer.write(chunk);
        });
      } catch (err) {
        // The write is aborted, never committed. The shared part key is not
        // deleted: a concurrent upload of the same part may have committed it.
        // At most the part's bound was written, and the expiry sweep removes
        // part objects of sessions that never complete.
        await writer.abort(err).catch(() => {});
        // If the session ended meanwhile (an expiry sweep removed it), no later
        // cleanup will see this key: remove what this write left.
        // Only a successful read that finds no row counts: a read error leaves
        // the key alone (a concurrent upload may have committed it).
        const now = await readSession(uploadSessionId).catch(() => 'unknown' as const);
        if (now === null) await deleteLatePart(session, partNumber, storageTarget);
        throw err;
      }
      await writer.close();
      // A sweep may have ended the session while this write ran; then nothing
      // would ever clean up the part it just committed.
      // The same when it ended as refused, aborted or completed: such a
      // session's parts are never used again, and its cleanup may already
      // have run.
      const afterWrite = await readSession(uploadSessionId).catch(() => 'unknown' as const);
      if (
        afterWrite === null ||
        (afterWrite !== 'unknown' &&
          (isAbortedStatus(afterWrite.status) || afterWrite.status === 'completed'))
      ) {
        // The sweep covers every part of an aborted or refused session, but
        // finds a completed one only by a part row.
        if (!(await deleteLatePart(session, partNumber, storageTarget)) && afterWrite?.status === 'completed') {
          await db.create({
            model: 'uploadParts',
            data: { uploadSessionId, partNumber, etag: `proxy-sha256-${hasher.digest('hex')}`, size, checksumSha256Base64: null },
            namespace,
          }).catch(() => {});
        }
        // A session another request completed meanwhile is reported as
        // completed, so a client replays it under the same key and reconciles
        // the stored version instead of starting over.
        if (afterWrite === null) throw errors.sessionNotFound();
        if (isRecordedExpiry(afterWrite)) throw errors.uploadExpired();
        throw afterWrite.status === 'completed' ? errors.uploadAlreadyCompleted() : errors.uploadAborted();
      }

      const etag = `proxy-sha256-${hasher.digest('hex')}`;

      await db.create({
        model: 'uploadParts',
        data: { uploadSessionId, partNumber, etag, size, checksumSha256Base64: null },
        namespace,
      });

      if (session.status === 'pending') {
        // Conditional on 'pending': updateMany, so a session refused or moved on
        // meanwhile is a zero-match no-op rather than a not-found error.
        await db.updateMany({
          model: 'uploadSessions',
          where: [
            { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
            { field: 'status', operator: 'eq', value: 'pending' },
          ],
          data: { status: 'in_progress' },
          namespace,
        });
      }

      events.emit('part.recorded', createPartRecordedEvent({ uploadSessionId, partNumber, size }, ctx.requestId));
      return { etag, size };
    },

    async completePart(uploadSessionId: string, partNumber: number, etag: string, size: number, ctx: FileProviderContext, uploadSessionToken?: string): Promise<void> {
      const session = await db.findOne<UploadSession>({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        namespace,
      });

      if (!session) throw errors.sessionNotFound();
      this.assertSessionAccess(session, ctx, uploadSessionToken);
      assertSessionTakesParts(session);
      // Init refuses more than 10,000 parts; a session created before that
      // keeps its declared part range (cleanup of its unrecorded parts stops
      // at the cap).
      if (partNumber < 1 || partNumber > session.totalParts) throw errors.invalidPartNumber();
      if (!etag || etag.trim() === '') throw errors.invalidEtag();

      const existingPart = await db.findOne<{ partNumber: number; etag: string; size: number }>({
        model: 'uploadParts',
        where: [
          { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
          { field: 'partNumber', operator: 'eq', value: partNumber },
        ],
        namespace,
      });

      if (existingPart) {
        if (existingPart.etag === etag && existingPart.size === size) return; // Idempotent success
        throw errors.partConflict(uploadSessionId, partNumber);
      }

      await db.create({
        model: 'uploadParts',
        data: { uploadSessionId, partNumber, etag, size, checksumSha256Base64: null },
        namespace,
      });

      // Update status to in_progress if still pending
      if (session.status === 'pending') {
        // Conditional on 'pending': updateMany, so a session refused or moved on
        // meanwhile is a zero-match no-op rather than a not-found error.
        await db.updateMany({
          model: 'uploadSessions',
          where: [
            { field: 'uploadSessionId', operator: 'eq', value: uploadSessionId },
            { field: 'status', operator: 'eq', value: 'pending' },
          ],
          data: { status: 'in_progress' },
          namespace,
        });
      }

      events.emit('part.recorded', createPartRecordedEvent({ uploadSessionId, partNumber, size }, ctx.requestId));
    },

    async completeSession(uploadSessionId: string, ctx: FileProviderContext, uploadSessionToken?: string): Promise<CompletedUpload> {
      let session = await readSession(uploadSessionId);
      if (!session) throw errors.sessionNotFound();
      this.assertSessionAccess(session, ctx, uploadSessionToken);

      // Claim the session ('completing') before changing anything, so it
      // completes at most once and no abort runs alongside. A session another
      // call holds (in another process: calls in this one run one at a time,
      // see below) is polled until that call ends, for at most
      // SERIALIZED_WAIT_TIMEOUT_MS; its recorded result is then returned. A
      // claim past the completion timeout is taken over. A 'publishing'
      // session is finished at once, even past its expiry: what it publishes
      // is decided, and any completion call may finish it (publishSession).
      const waitUntil = Date.now() + SERIALIZED_WAIT_TIMEOUT_MS;
      let claim: string | undefined;
      let buckets: CompletionStitchBuckets | undefined;
      let writeTarget: StorageTargetName | undefined;
      let parts: Array<{ partNumber: number; etag: string }> = [];
      while (claim === undefined) {
        if (isRecordedExpiry(session)) throw errors.uploadExpired();
        if (isAbortedStatus(session.status)) throw errors.uploadAborted();
        if (session.status === 'completed') return recordedResult(session);
        if (session.status === 'publishing') return publishSession(session, ctx);
        if (!(session.status === 'completing' && !isStaleClaim(session))) {
          // A partly published session of an earlier FileFn is finished as published.
          const adopted = await adoptLegacyPublication(session);
          if (adopted !== undefined) {
            if (!adopted) throw errors.sessionNotFound();
            session = adopted;
            continue;
          }
        }
        // A live completion claim can still publish past the expiry: it is
        // waited for below, never reported as expired. Anything else past it
        // is recorded as expired first (as an init replay would), so the
        // answer is durable and a replay of the key agrees with it.
        if (isExpiredAt(session.expiresAt) && !(session.status === 'completing' && !isStaleClaim(session))) {
          const ended = await expireSession(session);
          if (ended.applied) throw errors.uploadExpired();
          if (!ended.current) throw errors.sessionNotFound();
          session = ended.current;
          continue;
        }

        let current: UploadSession | null;
        if (session.status === 'completing' && !isStaleClaim(session)) {
          if (Date.now() >= waitUntil) throw errors.uploadCompletionInProgress();
          await delay(COMPLETION_POLL_INTERVAL_MS);
          current = await readSession(uploadSessionId);
        } else {
          const admission = await admitCompletion(session, ctx);
          if ('error' in admission) {
            // Checked against a session another call may have moved on
            // meanwhile: decide again from the session as it is now.
            const fresh = await readSession(uploadSessionId);
            if (!fresh) throw errors.sessionNotFound();
            if (fresh.status !== session.status || fresh.completionClaim !== session.completionClaim) {
              session = fresh;
              continue;
            }
            // End a stale claim without replacing its stitch record, so the
            // owner can abort the session instead of waiting for expiry.
            if (session.status === 'completing') {
              const previousClaim = session.completionClaim ?? null;
              const ended = await updateSessionIf(
                uploadSessionId,
                { status: 'completing', completionClaim: previousClaim },
                { status: 'in_progress' },
                (row) => row.status === 'in_progress' && (row.completionClaim ?? null) === previousClaim,
              );
              if (!ended.applied) {
                if (!ended.current) throw errors.sessionNotFound();
                session = ended.current;
                continue;
              }
            }
            if (admission.failure === 'quota') recordQuotaDenial(metrics);
            if (admission.failure === 'parts_missing') recordUploadFailure(metrics, 'parts_missing');
            throw admission.error;
          }
          parts = admission.parts;
          // Admission takes time: a session that expired meanwhile is ended above, never taken over.
          if (isExpiredAt(session.expiresAt)) continue;
          const policy = policies.get(session.policy);
          writeTarget = policy ? resolveStorageTarget(policy) : undefined;
          const claimed = await claimCompletion(
            session, session.uploadMode === 'proxy' ? writeTarget ?? defaultStitchBucket() : undefined,
          );
          if ('claim' in claimed) {
            claim = claimed.claim;
            buckets = claimed.buckets;
            break;
          }
          current = claimed.current;
        }
        if (!current) throw errors.sessionNotFound();
        session = current;
      }

      // A failure before the move to 'publishing' (this call writes nothing
      // else) returns the session to the status it was claimed from
      // ('in_progress' for a claim taken over from a stale one, whose parts
      // were all recorded), so it can be retried or aborted at once, and
      // deletes a proxy object it stitched. A failure after it leaves the
      // session 'publishing' for the next completion call to finish; no abort,
      // release or expiry ends it meanwhile. A call that failed after its claim
      // was taken over and the session completed returns the recorded result.
      const claimedSession = session;
      let stitched: StitchAttempt | undefined;
      // Once per call, and not after the key was handed to the session's refusal
      // or publication, which deletes or records it.
      const discardStitched = async (): Promise<boolean> => {
        const attempt = stitched;
        stitched = undefined;
        return attempt === undefined || deleteAttemptObject(claimedSession, attempt);
      };
      try {
        return await completeClaimedSession(session, claim, parts);
      } catch (err) {
        const discarded = await discardStitched();
        const now = await readSession(uploadSessionId).catch(() => undefined);
        // Completed by another call (a claim of another nonce): its result.
        // An error of this call's own publication (its effects) is rethrown.
        if (now?.status === 'completed' && claimNonce(now.completionClaim) !== claimNonce(claim)) {
          return recordedResult(now);
        }
        if (now?.status === 'completing' && now.completionClaim === claim) {
          const releasedStatus = claimedSession.status === 'completing' ? 'in_progress' : claimedSession.status;
          // A stitch left behind keeps this claim, so the next call deletes it.
          await releaseClaim(uploadSessionId, claim, releasedStatus, discarded ? previousStitchClaim(claimedSession) : undefined);
        }
        if (err instanceof errors.FileFnError) {
          switch (err.code) {
            case errors.ErrorCodes.STORAGE_STAT_UNAVAILABLE:
              recordUploadFailure(metrics, 'size_unverified');
              break;
            case errors.ErrorCodes.UPLOAD_INCOMPLETE:
              recordUploadFailure(metrics, 'parts_missing');
              break;
            case errors.ErrorCodes.UPLOAD_SIZE_MISMATCH:
              recordUploadFailure(metrics, 'size_mismatch');
              break;
          }
        }
        throw err;
      }

      async function completeClaimedSession(
        session: UploadSession,
        claim: string,
        parts: Array<{ partNumber: number; etag: string }>,
      ): Promise<CompletedUpload> {
        const policy = policies.get(session.policy);
        const proxy = session.uploadMode === 'proxy';
        const claimed = { ...session, completionClaim: claim, completionStitchBuckets: buckets };
        const attempts = proxy ? claimStitches(claimed) : undefined;
        const currentPolicyTarget = policy ? resolveStorageTarget(policy) : undefined;
        const policyStorageTarget = proxy ? writeTarget : session.uploadtarget ?? currentPolicyTarget;
        // Resolve legacy cleanup after acquisition, as on dev. If acquisition
        // crossed a policy move, only use the different fallback while it holds.
        const completionCleanup: CleanupTarget = proxy && (currentPolicyTarget === undefined || currentPolicyTarget !== writeTarget)
          ? sessionCleanupTarget(session)
          : { target: proxy ? currentPolicyTarget : policyStorageTarget };
        const attemptKey = attemptStorageKey(session, claim);

        const fileId = session.fileId || generateFileFnId('file');
        // Publish the version allocated at init, whose ID is part of the storage key.
        // Sessions created before init allocated it have none, so mint one for
        // them; the move to 'publishing' records it before anything uses it.
        const versionId = session.completionVersionId || generateFileFnId('ver');

        // A files row pointing at this session's own versionId was written by this
        // session (as an earlier version of FileFn published), never by a rival.
        const isOwnRow = (file: { currentVersionId: string } | null) => file?.currentVersionId === versionId;
        const fileKey = fileCommitLock.fileKey(fileId);

        // Refuse early, before any storage completion, when the file already exists
        // and the caller cannot write it (for example a session whose init ran
        // before another principal created the file). Nothing the session uploaded
        // is kept, including a final object an interrupted attempt left.
        // A replacement is refused too when its file is no longer the one init
        // recorded, or when an older server's init recorded none.
        const initTarget = session.completionPublication?.targetAtInit ? session.completionPublication : undefined;
        const mayPublishInto = async (file: StoredFile | null): Promise<boolean> => {
          if (isOwnRow(file)) return true;
          const target = initTarget?.baseVersionId ? initTarget : undefined;
          if (target && (!file || (file.generationId ?? null) !== (target.baseGenerationId ?? null))) return false;
          return !file || (initTarget !== undefined && await canWriteFileNow(fileId, ctx));
        };
        if (session.fileId && !(await mayPublishInto(await findStoredFile(fileId)))) {
          // Refused only while this call still holds the session: one
          // whose claim was taken over refuses and deletes nothing.
          if (!(await fenceRefusedSession(uploadSessionId, claim, previousStitchClaim(session)))) return lostClaimResult(uploadSessionId);
          await abortStorageUpload(session);
          await deleteRefusedUploads(session);
          throw errors.forbidden({ fileId, operation: 'replace' });
        }

        // Before storage completion, wait for a commit of this fileId that is
        // already running. A stuck one makes this call fail with the retryable
        // 409 while it has changed nothing; only a commit that starts during this
        // call's own storage step can keep it waiting below.
        await runSerialized(fileKey, async () => {}, { ...fileKeyOptions(session), evictableAt: undefined });

        // Finalize storage. A proxy stitch writes only this call's own object
        // (attemptKey), so a holder that stalled past the completion timeout
        // and was taken over cannot rewrite or truncate the object the call that
        // took over published, even with its I/O already in flight; the claim
        // checks before each storage step only save it work. Multipart
        // completion assembles the same recorded parts whoever runs it; a call
        // that finds the upload already consumed by an earlier holder of the
        // session goes on from the object it left.
        if (
          session.uploadMode === 'multipart-signed-url' &&
          getStorageCapabilities(storage, policyStorageTarget).multipart &&
          storage.completeMultipartUpload &&
          session.storageUploadId
        ) {
          if (!(await holdsClaim(uploadSessionId, claim))) return lostClaimResult(uploadSessionId);
          // Checked before storage is finalized (sessions created before init
          // checked it): the size is verified with statObject below.
          if (typeof storage.statObject !== 'function') {
            throw sizeUnverified('Upload storage adapter does not implement statObject', ctx.requestId, uploadSessionId);
          }
          try {
            await storage.completeMultipartUpload({
              key: session.storageKey,
              target: policyStorageTarget,
              uploadId: session.storageUploadId,
              parts: parts.sort((a, b) => a.partNumber - b.partNumber).map(p => ({ partNumber: p.partNumber, etag: p.etag })),
            });
          } catch (err) {
            // S3 and R2 answer NoSuchUpload for an upload already completed.
            // Continue when the upload was consumed and the object exists, at
            // any size: the size check below then refuses an oversized one and
            // deletes it, instead of leaving it for good.
            // Only a per-session key (a pre-allocated version ID) is known to
            // hold this upload's object; a legacy shared key may hold another
            // version's, so it keeps the exact-size check.
            let recoveredSize: number;
            try {
              recoveredSize = (await storage.statObject({ key: session.storageKey, target: policyStorageTarget })).size;
            } catch (error) {
              if (isMissingStorageObject(error)) throw err;
              throw sizeUnverified('Recovered upload storage stat failed', ctx.requestId, uploadSessionId);
            }
            if (!session.completionVersionId && recoveredSize !== session.size) throw err;
          }
        } else if (attempts) {
          // Stitch proxy parts
          if (!storage.openUploadStream || !storage.openDownloadStream) {
              throw new Error('Storage adapter does not support streaming required for proxy upload completion');
          }
          const openDownloadStream = storage.openDownloadStream.bind(storage);

          // The part objects stay until the session is completed, so every
          // holder of the session finds them.
          const sortedParts = parts.sort((a, b) => a.partNumber - b.partNumber);
          if (!(await proxyPartsPresent(session, sortedParts, policyStorageTarget, ctx.requestId))) {
            // Never open (and so truncate) an object without every part.
            // The public error names neither the session nor the part keys.
            throw missingProxyPart(ctx.requestId, uploadSessionId);
          } else {
            if (!(await holdsClaim(uploadSessionId, claim))) return lostClaimResult(uploadSessionId);
            stitched = attempts[0];
            if (stitched.target === null) completionCleanup.ownImplicitKey = stitched.key;
            const writeStream = await storage.openUploadStream({
                key: attemptKey,
                target: policyStorageTarget,
                contentType: session.mimeType
            });

            const writer = writeStream.getWriter();
            const readPart = async <T>(read: () => Promise<T>): Promise<T> => {
              try {
                return await read();
              } catch (error) {
                if (isMissingStorageObject(error)) throw missingProxyPart(ctx.requestId, uploadSessionId);
                throw error;
              }
            };
            try {
                for (const part of sortedParts) {
                    const partKey = proxyPartKey(session.storageKey, part.partNumber);
                    const readStream = await readPart(() => openDownloadStream({ key: partKey, target: policyStorageTarget }));
                    const reader = readStream.getReader();

                    try {
                        while (true) {
                            const { done, value } = await readPart(() => reader.read());
                            if (done) break;
                            await writer.write(value);
                        }
                    } finally {
                        reader.releaseLock();
                    }
                }
            } catch (err) {
                // A failed stitch never commits the object it was writing.
                await writer.abort(err).catch(() => {});
                throw err;
            }
            await writer.close();
          }
        }

        // The stored object must be exactly the declared size: policy limits and
        // quota were checked against it. A stat that fails (or an adapter that
        // cannot stat) fails the completion, which can be retried; it never
        // publishes an object of unknown size.
        if (typeof storage.statObject !== 'function') {
          throw sizeUnverified('Upload storage adapter does not implement statObject', ctx.requestId, uploadSessionId);
        }
        let storedSize: number;
        try {
          storedSize = (await storage.statObject({ key: attemptKey, target: policyStorageTarget })).size;
        } catch {
          throw sizeUnverified('Completed upload storage stat failed', ctx.requestId, uploadSessionId);
        }
        if (storedSize !== session.size) {
          // Refused while this call still holds the session, then everything it
          // uploaded is deleted: an oversized object is never left in storage.
          if (!(await fenceRefusedSession(uploadSessionId, claim))) {
            // Taken over meanwhile: this call's own stitch is never published.
            // Reference-checked: never removes what the winner published.
            await discardStitched();
            return lostClaimResult(uploadSessionId);
          }
          // Refused for good; a cleanup failure leaves the row for the sweep
          // and never replaces the size error.
          stitched = undefined;
          await deleteRefusedUploads(claimed, completionCleanup).catch((error: unknown) => {
            logger?.warn('Refused upload not fully cleaned up; the expiry sweep retries it', {
              uploadSessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          throw errors.uploadSizeMismatch(session.size, storedSize);
        }

        // Every upload publishes its own object. With `dedup.enabled` its
        // checksum is still recorded.
        let checksumSha256Base64: string | null = null;

        const storageTarget = policy || session.uploadtarget != null ? policyStorageTarget : undefined;
        if (dedup && dedup.isEnabled()) {
          if (!storage.openDownloadStream) {
            throw new Error('Storage adapter does not support streaming downloads required for deduplication');
          }
          checksumSha256Base64 = await dedup.computeHashFromStream(
            await storage.openDownloadStream({ key: attemptKey, target: policyStorageTarget }),
          );
        }

        // Publish. Under the fileId key (only database steps, see
        // runSerialized above), decide against the file as it is now, refusing
        // a file the caller cannot write, and move the session to 'publishing'
        // with that decision recorded (completionPublication) before any file
        // or version row is written. The move is conditional on this call's
        // claim, so a call taken over (it ran past the completion timeout)
        // writes nothing. From it on, the session is never released, aborted or
        // expired, and any completion call finishes it (publishSession).
        // This claim's history names the earlier retakes' objects.
        const unused = new Map<string, RecordedStitchTarget | undefined>();
        if (!proxy) unused.set(attemptKey, session.uploadtarget ?? undefined);
        for (const { key, target } of attempts ?? []) {
          // A legacy session may use another session's plain key.
          if (key !== session.storageKey || session.completionVersionId || key === attemptKey) unused.set(key, target);
        }
        // A legacy retake may have omitted a previous plain stitch from its claim.
        if (session.completionVersionId && !unused.has(session.storageKey)) unused.set(session.storageKey, undefined);
        unused.delete(attemptKey);
        const unusedKeyTargets = Object.fromEntries([...unused].filter((entry): entry is [string, RecordedStitchTarget] => entry[1] !== undefined));
        const publication: CompletionPublication = {
          versionId,
          storageKey: attemptKey,
          ...(storageTarget !== undefined ? { storageTarget } : {}),
          checksumSha256Base64,
          baseVersionId: null,
          unusedKeys: [...unused.keys()],
          ...(Object.keys(unusedKeyTargets).length > 0 ? { unusedKeyTargets } : {}),
        };
        const publishingClaim = revisedClaim(claim);
        const decision = await runSerialized(fileKey, async (): Promise<'publishing' | 'refused' | 'lost'> => {
          const current = await requireMarkedFile(fileId);
          if (!(await mayPublishInto(current))) {
            // Fenced under the key; its storage deletes run after release.
            return (await fenceRefusedSession(uploadSessionId, claim)) ? 'refused' : 'lost';
          }
          publication.baseVersionId = current?.currentVersionId ?? null;
          publication.baseGenerationId = current?.generationId ?? null;
          const moved = await updateSessionIf(
            uploadSessionId,
            { status: 'completing', completionClaim: claim },
            { status: 'publishing', fileId, completionClaim: publishingClaim, completionPublication: publication },
            (row) => row.status !== 'completing' && row.completionClaim === publishingClaim,
          );
          return moved.applied ? 'publishing' : 'lost';
        }, { ...fileKeyOptions(session), keepWaiting: true });

        if (decision === 'lost') {
          await discardStitched();
          const now = await readSession(uploadSessionId);
          // Taken over and published by another call: help finish it.
          if (now?.status === 'publishing') return publishSession(now, ctx);
          return lostClaimResult(uploadSessionId, now);
        }
        stitched = undefined;
        if (decision === 'refused') {
          await deleteRefusedUploads(claimed, completionCleanup);
          throw errors.forbidden({ fileId, operation: 'replace' });
        }
        return publishSession(
          { ...claimed, status: 'publishing', fileId, completionClaim: publishingClaim, completionPublication: publication },
          ctx,
          { completionCleanup },
        );
      }
    },

    async abortSession(uploadSessionId: string, ctx: FileProviderContext, uploadSessionToken?: string): Promise<void> {
      let session = await readSession(uploadSessionId);

      if (!session) throw errors.sessionNotFound();
      this.assertSessionAccess(session, ctx, uploadSessionToken);
      // The session is ended with a conditional write before anything is
      // deleted, so an abort and a completion's claim exclude each other: a
      // session a completion holds gets 409, and one this abort ended can no
      // longer be claimed.
      for (;;) {
        if (session.status === 'completed') throw errors.uploadAlreadyCompleted();
        // Held by a completion, or publishing: a completion call finishes it.
        if (session.status === 'completing' || session.status === 'publishing') {
          throw errors.uploadCompletionInProgress();
        }
        // Already ended. A refused session may still have objects to delete; its
        // row records them for the expiry sweep, so leave it in place.
        if (isAbortedStatus(session.status)) return;
        // A partly published session of an earlier FileFn is finished by a
        // completion call (or the sweep), never aborted.
        const adopted = await adoptLegacyPublication(session);
        if (adopted !== undefined) {
          if (!adopted) throw errors.sessionNotFound();
          session = adopted;
          continue;
        }

        const fallback = sessionCleanupTarget(session);
        const ended = await updateSessionIf(
          uploadSessionId,
          { status: session.status },
          { status: 'aborted' },
          (row) => row.status === 'aborted',
        );
        if (ended.applied) {
          // A completion may have taken and released a claim since the abort
          // read the session. Clean up the claim that the abort actually fenced.
          const aborted = await readSession(uploadSessionId);
          if (aborted?.status === 'aborted') await discardSessionUpload(aborted, fallback);
          return;
        }
        // Deleted meanwhile by the expiry sweep, which also cleaned it up.
        if (!ended.current) return;
        session = ended.current;
      }
    },

    async cleanupExpiredSessions(): Promise<{ deletedSessions: number; abortedMultipart: number }> {
        // The sweep trusts the policies as they are now, before anything is
        // read. A session whose policy is missing or moved since, or whose
        // bucket another policy moved onto or off, is kept with its part rows.
        // The sweep can still delete stitches with a recorded bucket. It logs
        // an unconfirmed policy target once, even if the policy moves back.
        const snapshot = snapshotPolicies(policies);
        const keptUnconfirmed = new Set<string>();
        const invalidPolicyTargets = new Set<string>();
        const warnKept = (session: UploadSession) => {
            if (keptUnconfirmed.has(session.uploadSessionId)) return;
            keptUnconfirmed.add(session.uploadSessionId);
            warnUnconfirmedTarget(session);
        };
        const confirmedTarget = (session: UploadSession): string | undefined => {
            if (session.uploadtarget != null) return session.uploadtarget;
            if (invalidPolicyTargets.has(session.uploadSessionId)) return undefined;
            const target = snapshot.confirmedTarget(session.policy);
            if (target === undefined) {
                invalidPolicyTargets.add(session.uploadSessionId);
                warnKept(session);
            }
            return target;
        };
        const now = new Date().toISOString();
        const unreadable = new Set<string>();
        const warnUnreadable = (uploadSessionId: string, reason: string) => {
            unreadable.add(uploadSessionId);
            logger?.warn('Upload session kept: its cleanup record could not be read', { uploadSessionId, reason });
        };
        const readable = (session: UploadSession) => {
            if (unreadable.has(session.uploadSessionId)) return false;
            if (!hasReadableStitchBuckets(session.completionStitchBuckets)) {
                warnUnreadable(session.uploadSessionId, 'Invalid completionStitchBuckets');
                return false;
            }
            const publication = session.completionPublication;
            if (publication == null) return true;
            const { versionId, baseVersionId, baseGenerationId, createdGenerationId, storageKey,
                unusedKeys, unusedKeyTargets, priorCreationGenerationIds, targetAtInit } = publication;
            const needsStorageKey = session.status === 'publishing' ||
                (session.status === 'refused' && session.uploadMode === 'proxy' && !targetAtInit);
            // An adapter can drop an undefined value from a condition (Prisma
            // does), so a row delete without the version ID would match other
            // versions. An empty ID is valid: a refused replacement records it.
            if (!isStitchBucketRecord(publication) || typeof versionId !== 'string' ||
                (targetAtInit !== undefined && targetAtInit !== true) ||
                [baseVersionId, baseGenerationId, createdGenerationId].some((value) =>
                    value != null && typeof value !== 'string') ||
                ((needsStorageKey || storageKey != null) && typeof storageKey !== 'string') ||
                (unusedKeys == null && session.status === 'completed' && session.completionClaim === FILE_DELETED_CLAIM) ||
                [unusedKeys, priorCreationGenerationIds].some((values) =>
                    values != null && (!Array.isArray(values) || !values.every((value) => typeof value === 'string'))) ||
                (unusedKeyTargets != null && (!isStitchBucketRecord(unusedKeyTargets) ||
                    !Object.values(unusedKeyTargets).every(isRecordedStitchTarget)))) {
                warnUnreadable(session.uploadSessionId, 'Invalid completionPublication cleanup keys, targets or IDs');
                return false;
            }
            return true;
        };
        const readForSweep = async (uploadSessionId: string) => {
            if (unreadable.has(uploadSessionId)) return null;
            try {
                const session = await readSession(uploadSessionId);
                return session && readable(session) ? session : null;
            } catch {
                warnUnreadable(uploadSessionId, 'Could not read the session row or decode its stitch buckets');
                return null;
            }
        };
        const findForSweep = async (where: WhereClause[]) => {
            const query = { model: 'uploadSessions', where, namespace };
            try {
                return (await db.findMany<UploadSession>(query)).filter(readable);
            } catch {
                // A decoder can fail the whole result. Read the IDs without
                // decoding JSON, then isolate any failures to individual rows.
                const ids = await db.findMany<Pick<UploadSession, 'uploadSessionId'>>({ ...query, select: ['uploadSessionId'] });
                const sessions: UploadSession[] = [];
                for (let offset = 0; offset < ids.length; offset += SWEEP_READ_BATCH) {
                    const batch = await Promise.all(ids.slice(offset, offset + SWEEP_READ_BATCH)
                        .map(({ uploadSessionId }) => readForSweep(uploadSessionId)));
                    for (const session of batch) {
                        if (session) sessions.push(session);
                    }
                }
                return sessions;
            }
        };
        const retireRemovedStitches = async (session: UploadSession, removedKeys: ReadonlySet<string>) => {
            const { uploadSessionId } = session;
            let current: UploadSession | null = session;
            for (let attempt = 0; attempt < COMPLETED_PUBLICATION_UPDATE_ATTEMPTS; attempt++) {
                if (current?.status !== 'completed' || current.completionClaim !== FILE_DELETED_CLAIM) return;
                const publication = current.completionPublication;
                if (!publication?.unusedKeys?.length) return;
                const unusedKeys = publication.unusedKeys.filter((key) => !removedKeys.has(key));
                if (unusedKeys.length === publication.unusedKeys.length) return;
                // Admission is finished on a deleted publication. Use its
                // text field as a revision so adapters can compare it without
                // comparing JSON and older servers still see 'file-deleted'.
                // The revision changes as the list shrinks on each write.
                const updated = await db.updateMany({
                    model: 'uploadSessions', namespace,
                    where: completedPublicationWhere(current),
                    data: {
                        admission: `cleanup:${unusedKeys.length.toString(36)}`,
                        completionPublication: { ...publication, unusedKeys },
                    },
                });
                if (updated > 0) return;
                current = await readForSweep(uploadSessionId);
                if (!current?.completionPublication?.unusedKeys?.some((key) => removedKeys.has(key))) return;
            }
            throw new Error('Deleted publication changed during stitch cleanup');
        };
        // A 'publishing' session is finished by its next completion call, even
        // past its expiry (the file may already point at its version), and a
        // 'completing' one whose claim is live is still running: the sweep
        // leaves both. A stale claim's holder writes nothing once the sweep
        // deleted its row (see the conditional delete below).
        const unfinished = await findForSweep([
            { field: 'expiresAt', operator: 'lt', value: now },
            { field: 'status', operator: 'ne', value: 'completed' },
        ]);
        // A partly published session of an earlier FileFn is adopted as a
        // publication (adoptLegacyPublication) and finished with them; one
        // whose check fails is left for the next sweep.
        const toFinish: UploadSession[] = [];
        const expiredSessions: UploadSession[] = [];
        for (const session of unfinished) {
            if (session.status === 'completed' || session.expiresAt >= now) continue;
            if (session.status === 'publishing') {
                toFinish.push(session);
                continue;
            }
            if (session.status === 'completing' && !isStaleClaim(session)) continue;
            // A refused publication is cleaned up once the completion timeout
            // has passed since the refusal (its claim time, see rollForward);
            // its record is kept for good (see below).
            if (session.status === 'refused' && recordedPublication(session) && !isStaleClaim(session)) continue;
            let adopted: UploadSession | null | undefined;
            try {
                adopted = await adoptLegacyPublication(session, () => confirmedTarget(session));
            } catch {
                continue;
            }
            if (adopted === undefined) expiredSessions.push(session);
            else if (adopted?.status === 'publishing') toFinish.push(adopted);
        }
        // Nobody finished it: the sweep finishes it, as its owner's completion
        // call would (a failure leaves it for the next sweep). That writes rows
        // only, so it needs no confirmed target.
        for (const session of toFinish) {
            const ownerCtx = { principalId: isAnonymousSession(session) ? undefined : session.ownerId, tenantId: session.tenantId ?? undefined };
            await publishSession(session, ownerCtx, { cleanUp: false }).catch((err: unknown) => {
                logger?.warn('Expired upload session publication not finished; the next sweep retries it', {
                    uploadSessionId: session.uploadSessionId,
                    ...redactSecrets({ error: err instanceof Error ? err.message : String(err) }),
                });
            });
        }

        let deletedSessions = 0;
        let abortedMultipart = 0;

        // The sweep deletes a session's final object only when no completion
        // can publish that object or let dedup share it any more: the session
        // was refused, or it is a multipart session (a failed or stalled
        // completion may have finalized its object in storage), which the sweep
        // ends as aborted first. A proxy session keeps its final object; the
        // objects its claims stitched are deleted below.
        // One reference lookup for the whole sweep keeps any object that a
        // version or artifact references. Check each stitch under its recorded
        // bucket, using the snapshot for objects that did not record one.
        const mayOwnFinalizedObject = (session: UploadSession) =>
            session.uploadMode !== 'proxy' && ownsFinalObject(session);
        const candidateRefs = new Set<string>();
        // The completed sessions to clean up: those finished above, and those
        // whose failed cleanup kept their part rows (see deleteCompletedUploadObjects).
        const partRows = await db.findMany<{ uploadSessionId: string }>({
            model: 'uploadParts',
            where: [],
            select: ['uploadSessionId'],
            namespace
        });
        const sessionsWithParts = new Set(partRows.map((row) => row.uploadSessionId));
        const completedSessions: UploadSession[] = [];
        for (const uploadSessionId of new Set([...toFinish, ...partRows].map((row) => row.uploadSessionId))) {
            const session = await readForSweep(uploadSessionId);
            if (session?.status === 'completed') completedSessions.push(session);
        }
        const deletedPublications = (await findForSweep([
            { field: 'status', operator: 'eq', value: 'completed' },
            { field: 'completionClaim', operator: 'eq', value: FILE_DELETED_CLAIM },
        ])).filter((session) => session.status === 'completed' && session.completionClaim === FILE_DELETED_CLAIM);
        const completedIds = new Set(completedSessions.map(({ uploadSessionId }) => uploadSessionId));
        const savedAfterDelete = new Map<UploadSession, StitchAttempt[]>();
        for (const session of deletedPublications) {
            const publication = session.completionPublication;
            if (!storage.deleteObject || !publication?.unusedKeys?.length || completedIds.has(session.uploadSessionId)) continue;
            // With no part rows to drive cleanup, use the targets saved in
            // the publication or the bucket snapshot linked to it.
            const unused = ownStitches(session, unusedStitches(session, publication)).filter(({ target }) => target !== undefined);
            if (!unused.length) continue;
            savedAfterDelete.set(session, unused);
            for (const { key, target } of unused) {
                if (typeof target === 'string') candidateRefs.add(attemptRef(key, target));
            }
        }
        for (const session of [...expiredSessions, ...completedSessions]) {
            const policy = snapshot.registry.get(session.policy);
            const target = session.uploadtarget ?? (policy ? resolveStorageTarget(policy) : undefined);
            let attempts: StitchAttempt[] = [];
            if (session.status === 'completed') {
                attempts = unusedStitches(session).filter(({ key }) => ownsStitch(session, key));
            } else if (session.uploadMode === 'proxy') {
                if (session.status === 'refused') attempts = refusedStitches(session);
                else if (session.completionClaim) attempts = claimStitches(session);
            } else if (ownsFinalObject(session)) {
                attempts = [{ key: session.storageKey }];
            }
            for (const attempt of attempts) {
                if (attempt.target !== null && (attempt.target !== undefined || target !== undefined)) {
                    candidateRefs.add(attemptRef(attempt.key, stitchStorageTarget(attempt, target)));
                }
            }
        }
        const use = await findStorageRefUse({ db, namespace, policies: snapshot.registry, anyTarget: true }, candidateRefs);

        // A session the sweep keeps is still ended as aborted (while it has the
        // status and claim this sweep read), so a stale claim no longer holds
        // up deleting its file.
        const endKeptSession = async (session: UploadSession): Promise<void> => {
            if (isAbortedStatus(session.status)) return;
            await updateSessionIf(
                session.uploadSessionId,
                { status: session.status, completionClaim: session.completionClaim ?? null },
                { status: 'aborted' },
                (row) => row.status === 'aborted',
            ).catch(() => undefined);
        };

        const checkFor = (session: UploadSession, target: string | undefined): ReferenceCheck => ({
            target, use,
            confirm: () => target !== undefined && confirmedTarget(session) !== undefined,
            warnUnconfirmed: () => warnKept(session),
        });

        for (const session of expiredSessions) {
            // A refused publication's rows a completion call created and did
            // not remove again (see rollForward). They name no bucket.
            const refusedPublication = session.status === 'refused' ? recordedPublication(session) : undefined;
            if (refusedPublication && session.fileId) {
                // The record of a refused replacement leaves its version out,
                // so the session names it. Only a row with the replaced file's
                // mark is removed: any other may belong to a file stored since.
                const mark = refusedPublication.versionId ? undefined : refusedPublication.baseGenerationId;
                const versionId = (mark && session.completionVersionId) || refusedPublication.versionId;
                await deletePublicationRows(session.fileId, { ...refusedPublication, versionId }, mark);
            }
            const proxy = session.uploadMode === 'proxy';
            // Early refusal admitted the recorded parts before taking a claim.
            // No rows now means its immediate cleanup confirmed their deletes.
            const emptyRefusal = proxy && session.status === 'refused' && !isRecordedExpiry(session) &&
                !session.completionClaim && !refusedPublication && !sessionsWithParts.has(session.uploadSessionId);
            const storageTarget = emptyRefusal ? undefined : confirmedTarget(session);
            if (storageTarget === undefined && !proxy) {
                await endKeptSession(session);
                continue;
            }
            const check = checkFor(session, storageTarget);
            // A refused publication's storage was finalized before its move to
            // 'publishing': no multipart upload is left to abort. The row is the
            // only record of the upload, so it stays for the next sweep until
            // an abort on its resolved target succeeds or that target answers
            // that this upload is gone (a finalized one is gone too), and the
            // legacy policy fallback still holds afterwards.
            if (storageTarget !== undefined && session.storageUploadId && storage.abortMultipartUpload && !refusedPublication) {
                let released = false;
                try {
                    await storage.abortMultipartUpload({
                        key: session.storageKey,
                        target: storageTarget,
                        uploadId: session.storageUploadId
                    });
                    abortedMultipart++;
                    released = true;
                } catch (error) {
                    released = isUploadAbsent(error, session.storageUploadId);
                }
                const confirmed = isConfirmed(check);
                if (!released || !confirmed) {
                    if (confirmed) {
                        logger?.warn('Expired upload session kept: storage has not confirmed its multipart upload aborted; the next sweep retries it', {
                            uploadSessionId: session.uploadSessionId,
                            policyKnown: policies.get(session.policy) !== undefined,
                            ...(session.uploadtarget == null ? {} : { storageTarget: session.uploadtarget }),
                        });
                    }
                    await endKeptSession(session);
                    continue;
                }
            }

            // If a part object or a refused session's final object cannot be
            // deleted, keep the session and its part rows for the next sweep.
            const partsDeleted = emptyRefusal || (isConfirmed(check) && await deleteProxyTempPartObjects(session, check));
            let objectDeleted = session.status === 'refused'
                ? proxy
                    ? await deleteUnreferenced(session, refusedStitches(session), check)
                    : await deleteOwnUnpublishedObject(session, check)
                : true;
            if (!proxy && !isConfirmed(check)) {
                await endKeptSession(session);
                continue;
            }
            if (!proxy && !partsDeleted) {
                continue;
            }
            // A refused publication's record is never deleted: a completion
            // call may resume after any delay and write its rows, which every
            // later sweep removes (above). Its parts and objects are deleted.
            if (refusedPublication) {
                if (!partsDeleted || !objectDeleted || !isConfirmed(check)) continue;
                await db.deleteMany({
                    model: 'uploadParts',
                    where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
                    namespace
                });
                continue;
            }
            // A proxy session's claims may have stitched objects, which its
            // row records, and a multipart session's own object may have been
            // finalized. It is first ended as aborted while it still has the
            // status and claim this sweep read (a stale holder that moved it on
            // meanwhile keeps it, and one that did not can no longer publish),
            // then those objects are deleted; the row stays for the next sweep
            // while a delete fails.
            let status = session.status;
            if (status !== 'refused' && (proxy ? !!session.completionClaim : mayOwnFinalizedObject(session))) {
                if (status !== 'aborted') {
                    const fenced = await updateSessionIf(
                        session.uploadSessionId,
                        { status, completionClaim: session.completionClaim ?? null },
                        { status: 'aborted' },
                        (row) => row.status === 'aborted',
                    ).catch(() => ({ applied: false as const }));
                    if (!fenced.applied) continue;
                    // Read back before deleting: an adapter that reselects
                    // with the write's condition can report a row a
                    // completion changed and restored meanwhile as written.
                    const ended = await readSession(session.uploadSessionId).catch(() => null);
                    if (ended?.status !== 'aborted' || (ended.completionClaim ?? null) !== (session.completionClaim ?? null)) continue;
                    status = 'aborted';
                }
                objectDeleted = proxy
                    ? await deleteClaimStitch(session, check, use)
                    : await deleteOwnUnpublishedObject(session, check);
            }
            if (!emptyRefusal && !isConfirmed(check)) {
                await endKeptSession({ ...session, status });
                continue;
            }
            if (!partsDeleted || !objectDeleted) continue;
            // Only while it still has the status this sweep read (or ended it
            // with): a session refused meanwhile keeps its row, the record of
            // what to delete, and so does one a completion moved on (to
            // 'publishing' or 'completed'). An expired session is never claimed
            // anew, so a completion of it that loses its row here writes nothing.
            const removed = await db.deleteMany({
                model: 'uploadSessions',
                where: [
                    { field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId },
                    { field: 'status', operator: 'eq', value: status },
                ],
                namespace
            });
            if (removed === 0) {
                continue;
            }
            await db.deleteMany({
                model: 'uploadParts',
                where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
                namespace
            });
            deletedSessions++;
        }

        // Rows a completion call resuming late wrote for a completed
        // publication whose file was deleted since, and did not remove again
        // (see rollForward). deleteFile records such a session (its claim),
        // and the record is kept: a completion call may resume after any
        // delay, so every sweep removes such rows again.
        for (const session of deletedPublications) {
            const publication = session.completionPublication;
            try {
                if (publication && session.fileId) await deletePublicationRows(session.fileId, publication);
            } catch (err) {
                logger?.warn('Deleted file\'s late publication rows not removed; the next sweep retries it', {
                    uploadSessionId: session.uploadSessionId,
                    ...redactSecrets({ error: err instanceof Error ? err.message : String(err) }),
                });
            }
            const unused = savedAfterDelete.get(session);
            if (!publication || !unused) continue;
            // A reference can protect a copy in another bucket, so only
            // remove keys storage confirmed absent from the saved bucket.
            const removedKeys = new Set<string>();
            await deleteUnreferenced(session, unused, { target: undefined, use }, { removedKeys });
            const buckets = session.completionStitchBuckets;
            if (buckets?.plain && !removedKeys.has(session.storageKey) && unused.some(({ key }) => key === session.storageKey)) {
                // unusedStitches uses this retake to link the bucket snapshot
                // to the publication while the plain stitch still needs it.
                removedKeys.delete(stitchKey(session.storageKey, buckets.nonce));
            }
            if (removedKeys.size === 0) continue;
            await retireRemovedStitches(session, removedKeys).catch(() => {
                logger?.warn('Could not record cleaned stitches for a deleted file; the next sweep retries it', {
                    uploadSessionId: session.uploadSessionId,
                });
            });
        }

        for (const session of completedSessions) {
            const unused = ownStitches(session, unusedStitches(session));
            // With no object of its own left, only the part rows remain: they name no bucket.
            const hasObjects = session.uploadMode === 'proxy' || unused.length > 0;
            const check = hasObjects ? checkFor(session, confirmedTarget(session)) : { target: undefined, use };
            if (await deleteCompletedUploadObjects(session, unused, check, hasObjects ? check : undefined)) {
                await deleteCompletedPartRows(session.uploadSessionId);
            }
        }

        // An earlier server's key ends with its completed session's expiry. The
        // row stays, as every completed session's does: a completion call
        // resuming late and a running file delete still read it. Last and in
        // bounded batches, since an upgraded app has all its old rows at once;
        // save the cursor when unreadable rows would otherwise fill those
        // batches again. Start again at the beginning after reaching the end.
        try {
            const start = await readLegacyKeyCursor();
            let after = start;
            let needsCursor = start !== undefined;
            const eligible: WhereClause[] = [
                { field: 'expiresAt', operator: 'lt', value: now },
                { field: 'status', operator: 'eq', value: 'completed' },
                { field: 'idempotencyKey', operator: 'ne', value: null },
            ];
            for (let batch = 0; batch < LEGACY_KEY_BATCHES; batch++) {
                const rows = await db.findMany<{ uploadSessionId: string }>({
                    model: 'uploadSessions',
                    where: after === undefined ? eligible : [
                        ...eligible, { field: 'uploadSessionId', operator: 'gt', value: after },
                    ],
                    orderBy: [{ field: 'uploadSessionId', direction: 'asc' }],
                    select: ['uploadSessionId'],
                    limit: LEGACY_KEY_BATCH,
                    namespace,
                });
                if (rows.length === 0) {
                    after = undefined;
                    break;
                }
                const ids = rows.map(({ uploadSessionId }) => uploadSessionId).filter((id) => !unreadable.has(id));
                const sessions = ids.length === 0 ? [] : await findForSweep([
                    ...eligible, { field: 'uploadSessionId', operator: 'in', value: ids },
                ]);
                needsCursor ||= rows.some(({ uploadSessionId }) => unreadable.has(uploadSessionId));
                if (sessions.length > 0) {
                    await db.updateMany({
                        model: 'uploadSessions',
                        where: [{
                            field: 'uploadSessionId', operator: 'in', value: sessions.map(({ uploadSessionId }) => uploadSessionId),
                        }, ...eligible],
                        data: { idempotencyKey: null, idempotencyPayloadHash: null },
                        namespace,
                    });
                }
                if (rows.length < LEGACY_KEY_BATCH) {
                    after = undefined;
                    break;
                }
                after = rows[rows.length - 1].uploadSessionId;
            }
            if (needsCursor) await saveLegacyKeyCursor(start, after, now);
        } catch (err) {
            logger?.warn('Expired idempotency keys of earlier servers not cleared; the next sweep retries it', {
                error: err instanceof Error ? err.message : String(err),
            });
        }

        return { deletedSessions, abortedMultipart };
    }
  };

  // Calls completing one session run one at a time in this process, so a
  // retried call never finalizes storage or refuses alongside another call of
  // the same session; it reads the result the earlier call recorded. Across
  // processes the session's 'completing' claim does the same (see
  // completeSession). Once the call has run past the completion timeout (or
  // the session has expired), its key may be taken by a call that has waited
  // out SERIALIZED_WAIT_TIMEOUT_MS: that call finds the call's claim stale and
  // takes the session over (or reports it expired), as a call in another
  // process would. Sessions of one fileId run their storage steps concurrently (each
  // has its own storage key) and only their commit decision per fileId (see the
  // commit section) one at a time.
  const completeSessionNow = service.completeSession;
  service.completeSession = async (uploadSessionId, ctx, uploadSessionToken) => {
    const complete = () => completeSessionNow.call(service, uploadSessionId, ctx, uploadSessionToken);
    // expiresAt never changes after init; status is read again inside.
    const session = await readSession(uploadSessionId);
    if (!session) {
      return complete();
    }
    const expiresAtMs = Date.parse(session.expiresAt);
    const staleAtMs = Date.now() + completionTimeoutMs;
    return runSerialized(`session\u0000${namespace}\u0000${uploadSessionId}`, complete, {
      evictableAt: Number.isNaN(expiresAtMs) ? staleAtMs : Math.min(expiresAtMs, staleAtMs),
    });
  };

  return service;
}

export type UploadSessionService = ReturnType<typeof createUploadSessionService>;
