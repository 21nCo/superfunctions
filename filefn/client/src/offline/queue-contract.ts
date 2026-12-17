import type { UploadResult } from '../types.js';
import type { PendingLocalSourceMetadata } from '../preprocessing/types.js';

export const DEFAULT_OFFLINE_QUEUE_LIMITS = {
  maxEntries: 500,
  maxBytes: 1024 * 1024 * 1024,
} as const;

export const DEFAULT_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_MAX_UPLOAD_ATTEMPTS = 5;

export const DEFAULT_OBSERVE_INTERVAL_MS = 1000;

export type OfflineQueuePrincipal =
  | { kind: 'user'; principalId: string; tenantId?: string }
  | { kind: 'guest'; namespace: string };

/** Trusted, caller-supplied identity of a queue partition. */
export interface OfflineQueuePartition {
  serviceId: string;
  principal: OfflineQueuePrincipal;
}

/** An exclusive lock manager with the shape of `navigator.locks`. */
export interface OfflineQueueLockCoordinator {
  request<T>(
    name: string,
    options: { ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

/** The subset of `FileSystemDirectoryHandle` the queue uses. */
export interface OfflineQueueDirectoryHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OfflineQueueDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OfflineQueueFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  values(): AsyncIterable<{ kind: 'file' | 'directory'; name: string }>;
}

export interface OfflineQueueFileHandle {
  getFile(): Promise<Blob>;
  createWritable(): Promise<{
    write(data: ArrayBuffer | string): Promise<void>;
    close(): Promise<void>;
    /** Discards the writable without changing the file (OPFS). */
    abort?(): Promise<void>;
  }>;
}

export interface OfflineQueueLimits {
  /** Entries (journals) the partition may hold, as a non-negative safe integer. */
  maxEntries?: number;
  /** Bytes of staged data the partition may hold, as a non-negative safe integer. */
  maxBytes?: number;
}

export interface OfflineQueueUploader {
  /**
   * The account scope every replay of a generation is bound to (the built-in
   * transport: `offline.replayAccount`'s scope). When present, the queue
   * resolves it before each upload step and, the first time, journals it with
   * the generation's replay identity in the same write that claims the step,
   * before any request. Every send then uses the journaled scope
   * (`replayScope`). A later result that differs from it sends nothing: the
   * generation stays provisional (`FILEFN_REPLAY_SCOPE_MISMATCH`) under the
   * same key. A rejection or a null account sends nothing either: it is
   * the generation's own outcome (provisional, `scope-unconfirmed`, no
   * attempt used), and the pass goes on to other entries. Only a principal
   * mismatch stops the pass: the queue's own `currentPrincipal` check, which
   * runs after it, or a rejection with an OfflineQueueError
   * FILEFN_QUEUE_PRINCIPAL_MISMATCH (the credentials act for another
   * principal). Then no attempt is used and no waiter settles. A rejection
   * with an AbortError of its own (no pass abort or disposal) is a refusal
   * like any other.
   */
  replayScope?(principal: OfflineQueuePrincipal, signal: AbortSignal): Promise<string>;
  upload(input: {
    policy: string;
    file: File;
    fileName: string;
    metadata?: Record<string, unknown>;
    fileId: string;
    idempotencyKey: string;
    signal: AbortSignal;
    /**
     * Resolves when the credentials still act for the partition's principal,
     * else rejects with FILEFN_QUEUE_PRINCIPAL_MISMATCH. Call it immediately
     * before every request and retry (the built-in transport does), so no
     * request carries another account's credentials. It admits the request:
     * its first success marks the generation dispatched, so from then on an
     * `uploadFile` abort keeps the generation (FILEFN_QUEUE_UPLOAD_STARTED).
     * A rejection admits nothing: send no request after it.
     */
    assertPrincipal(): Promise<void>;
    /**
     * The same checks as `assertPrincipal()` (principal, current and not held
     * generation), but it admits no request: the generation is not marked
     * dispatched. For checks before a request is ready to go out, such as
     * around resolving its credentials; call `assertPrincipal()` right before
     * the request itself is sent.
     */
    checkPrincipal(): Promise<void>;
    /**
     * The scope journaled with the generation's replay identity (see
     * `replayScope()` above), present whenever the uploader resolves one.
     * The built-in transport sends it on every `upload/init`, the first
     * included, so the server refuses a replay that resolves to no account
     * or another one, creating nothing.
     */
    replayScope?: string;
    /**
     * A rejection is a failed attempt of this generation (it counts toward
     * `maxUploadAttempts`, and the pass goes on to other entries), an
     * AbortError of the uploader's own (its own timeout controller, say)
     * included. Only an abort of `signal` (the pass stopped, the queue was
     * disposed or the generation was cancelled or replaced) uses no attempt.
     */
  }): Promise<UploadResult>;
}

export interface OfflineQueueOperationContext {
  partition: OfflineQueuePartition;
  entryId: string;
  generation: number;
  /** Stable identity of this generation's verification and publication. */
  operationId: string;
  fileId: string;
  versionId: string;
  /** The publication attempt a `publish.run` or `publish.reconcile` call belongs to. */
  publicationAttemptId?: string;
  signal: AbortSignal;
  /** See `OfflineQueueUploader`: call it right before a request that uses the principal's credentials. */
  assertPrincipal(): Promise<void>;
}

export type OfflineQueueVerification = { verified: true; reason?: never } | { verified: false; reason?: string };

export type OfflineQueuePublicationCheck = { published: true; result?: unknown } | { published: false; result?: never };

/**
 * A verified outcome of one publication attempt, for `OfflineQueue.reconcile`.
 * `attemptId` is the entry's `publicationAttemptId`: an outcome of an earlier
 * attempt is refused (FILEFN_QUEUE_STALE_ATTEMPT).
 */
export type OfflineQueuePublicationOutcome = OfflineQueuePublicationCheck & { attemptId: string };

/**
 * A hook's rejection, an AbortError of its own included (its own timeout
 * controller, say), leaves the generation provisional (`ambiguous`) and the
 * pass goes on to other entries; only an abort of the context's `signal`
 * (the pass stopped, the queue was disposed or the generation was cancelled
 * or replaced) records nothing.
 */
export interface OfflineQueueHooks {
  /**
   * Confirms an uploaded generation. Only a plain `{ verified: true }` or
   * `{ verified: false, reason? }` (string reason) decides; a throw or any
   * other value leaves it provisional and it is verified again.
   */
  verify?(context: OfflineQueueOperationContext): Promise<OfflineQueueVerification>;
  publish?: {
    /**
     * Publishes a verified generation. Resolve with nothing, or with a plain
     * object whose only keys are `result` (exact JSON) and, optionally,
     * `published: true`: any other value (false, null, a primitive, a Date,
     * Map or class instance, `{ published: false }`, another key, a result
     * that does not survive a JSON round trip unchanged) confirms nothing and
     * leaves the publication unconfirmed, like a throw.
     */
    run(context: OfflineQueueOperationContext): Promise<{ published?: true; result?: unknown } | void>;
    /**
     * Reports whether an earlier, unconfirmed `run` for this operation took
     * effect. Called before any retry of `run`, never while a `run` this
     * queue started is still running in a live tab. `published: false` must
     * mean the attempt cannot take effect later. A check that is not a plain
     * `{ published: true, result? }` or `{ published: false }` confirms nothing.
     */
    reconcile?(context: OfflineQueueOperationContext): Promise<OfflineQueuePublicationCheck>;
    /**
     * `run` has the same effect when called again with the same `operationId`.
     * Without this or `reconcile`, an unconfirmed publication is never retried
     * on its own: call `OfflineQueue.reconcile` with the outcome.
     */
    idempotent?: boolean;
  };
}

/**
 * Reports the principal the uploader's and hooks' credentials act for right
 * now (null when signed out). The queue calls it before every request of an
 * upload, before claiming a step, before recording any outcome and before
 * every local read or write of the partition. Work runs only while it matches
 * the partition's principal, so staged work never runs under, and is never
 * shown to, another account (for example after an account switch in another
 * tab that shares cookies). It must not call the queue.
 */
export type OfflineQueueCurrentPrincipal = (
  signal: AbortSignal,
) => OfflineQueuePrincipal | null | undefined | Promise<OfflineQueuePrincipal | null | undefined>;

export interface OfflineQueueOptions {
  partition: OfflineQueuePartition;
  uploader: OfflineQueueUploader;
  /** Required: see `OfflineQueueCurrentPrincipal`. */
  currentPrincipal: OfflineQueueCurrentPrincipal;
  /**
   * Verification and publication hooks. Which of them a generation needs is
   * recorded when it is staged; an instance without a recorded hook leaves the
   * generation provisional (`hook-unavailable`) instead of skipping the step.
   */
  hooks?: OfflineQueueHooks;
  /** Lock manager to use when `navigator.locks` is absent; it must exclude every cooperating tab. */
  coordinator?: OfflineQueueLockCoordinator;
  /** OPFS directory holding the queue. Defaults to `filefn-offline-queue`. */
  rootDir?: string;
  /** Directory of pre-0.5 unscoped uploads, read only by the explicit legacy calls. */
  legacyRootDir?: string;
  /** Storage root. Defaults to `navigator.storage.getDirectory()`. */
  getRoot?: () => Promise<OfflineQueueDirectoryHandle>;
  limits?: OfflineQueueLimits;
  /** How long published entries are retained, in non-negative finite milliseconds. */
  terminalRetentionMs?: number;
  /** Upload attempts allowed per generation, as a non-negative safe integer. */
  maxUploadAttempts?: number;
  /**
   * Milliseconds between reads of entries with `whenSettled` waiters.
   * Zero disables polling. The maximum is 2,147,483,647 ms.
   */
  observeIntervalMs?: number;
  /**
   * Opens the channel on which the queues of every tab of the partition
   * announce runnable work (a staging, a released hold, a reconcile, a queue
   * disposed with work left), so a started `OfflineSync` in another tab runs
   * a pass at once. Defaults to `BroadcastChannel`; return undefined for none
   * (a sync then finds other tabs' work on its idle polls).
   */
  channel?: (name: string) => OfflineQueueChannel | undefined;
}

/** A cross-tab message channel: the part of `BroadcastChannel` the queue uses. */
export interface OfflineQueueChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data?: unknown }) => void): void;
  close(): void;
}

export interface OfflineQueueCapabilities {
  /** Whether durable queue operations can run. */
  durable: boolean;
  storage: 'opfs' | 'custom' | 'unavailable';
  locks: 'web-locks' | 'coordinator' | 'unavailable';
  reason?: 'storage-unavailable' | 'locks-unavailable';
}

export type OfflineQueuePhase =
  | 'staged'
  | 'uploading'
  | 'uploaded'
  | 'verifying'
  | 'verified'
  | 'publishing'
  | 'published'
  | 'rejected'
  | 'failed';

export interface OfflineQueuePending {
  stage: 'upload' | 'verification' | 'publication';
  /**
   * `scope-unconfirmed`: the replay account's scope could not be resolved
   * (no server account for the principal included), differs from the one
   * journaled with the generation, or the replay had no credentials for the
   * principal (`getAuthHeaders` returned none) while it still matched. No
   * attempt was used, no waiter settles, and the same key is replayed by a
   * later pass once the scope and credentials are back.
   */
  reason: 'ambiguous' | 'needs-reconcile' | 'retry-limit' | 'scope-unconfirmed';
  message?: string;
}

export interface OfflineQueueEntry {
  entryId: string;
  generation: number;
  operationId: string;
  fileId: string;
  policy: string;
  fileName: string;
  mimeType: string;
  size: number;
  metadata?: Record<string, unknown>;
  phase: OfflineQueuePhase;
  /** `published` only once publication of this generation is confirmed. */
  state: 'provisional' | 'published';
  /** The publication attempt in progress or last made; `reconcile` outcomes name it. */
  publicationAttemptId?: string;
  holds: Array<{ holdId: string; generation: number }>;
  attempts: number;
  upload?: UploadResult;
  verification?: { verified: boolean; reason?: string };
  publication?: { result?: unknown };
  pending?: OfflineQueuePending;
  error?: { code?: string; message: string };
  createdAt: string;
  updatedAt: string;
}

export interface OfflineQueueStageInput {
  /** Stable entry key. Defaults to the file ID. */
  entryId?: string;
  /** Stage only if the entry is at this generation (0: does not exist yet). */
  expectedGeneration?: number;
  policy: string;
  file: Blob;
  fileName?: string;
  mimeType?: string;
  fileId?: string;
  metadata?: Record<string, unknown>;
  localSource?: PendingLocalSourceMetadata;
  /**
   * Prefix of the new generation's replay key: visible ASCII, at most 200
   * characters. The key sent is always unique to the generation (the prefix,
   * then its operation ID), so no other generation, entry or later staging
   * can replay this generation's session. Defaults to a random key.
   */
  idempotencyKey?: string;
  /** Hold the new generation in the same journal write. */
  hold?: boolean;
}

export interface OfflineQueueUsage {
  entries: number;
  bytes: number;
}

export type OfflineQueueStageResult =
  | { status: 'staged'; entry: OfflineQueueEntry; holdId?: string }
  | {
      status: 'refused';
      reason: 'capacity';
      limit: 'entries' | 'bytes' | 'quota';
      usage: OfflineQueueUsage;
      limits: Required<OfflineQueueLimits>;
    }
  | { status: 'refused'; reason: 'generation-conflict'; currentGeneration: number }
  | { status: 'refused'; reason: 'publication-pending'; currentGeneration: number }
  /** The legacy upload was migrated before and that entry is gone (published or cancelled). */
  | { status: 'refused'; reason: 'already-migrated' }
  /**
   * The current principal is not the partition's: nothing of the partition
   * is returned (a staging that committed before the switch stays, for its
   * principal).
   */
  | { status: 'refused'; reason: 'principal-mismatch' }
  | { status: 'refused'; reason: 'locks-unavailable' | 'storage-unavailable' };

export type OfflineQueueProcessResult =
  | { status: 'published'; entry: OfflineQueueEntry }
  | {
      status: 'provisional';
      entry: OfflineQueueEntry;
      reason:
        | 'held'
        | 'ambiguous'
        | 'needs-reconcile'
        | 'rejected'
        | 'failed'
        | 'retry-limit'
        | 'hook-unavailable'
        /** See `OfflineQueuePending.reason`: nothing sent, no attempt used, resumed by a later pass. */
        | 'scope-unconfirmed';
    }
  /**
   * The pass stopped before its next effect: the caller's signal aborted
   * (`aborted`), or the current principal is not the partition's
   * (`principal-mismatch`). Carries no entry data; the entry stays as it was
   * journaled, for a live pass of its principal to resume or reconcile.
   */
  | { status: 'stopped'; reason: 'aborted' | 'principal-mismatch' }
  | { status: 'superseded' }
  | { status: 'busy' }
  | { status: 'not-found' };

/** One entry of a `processAll` pass: its result, or the error that stopped only that entry. */
export type OfflineQueueProcessAllItem =
  | { entryId: string; result: OfflineQueueProcessResult }
  | { entryId: string; error: Error };

export type OfflineQueueEvent =
  | { type: 'published'; entry: OfflineQueueEntry }
  | { type: 'provisional'; entry: OfflineQueueEntry };

/** A hold is refused once publication of the generation has started or it is final. */
export type OfflineQueueHoldResult =
  | { status: 'held'; holdId: string }
  | { status: 'refused'; reason: 'publication-started' | 'final'; phase: OfflineQueuePhase };

export interface OfflineQueueReclaimResult {
  removedEntries: number;
  removedFiles: number;
  freedBytes: number;
}

export interface LegacyPendingUploadSummary {
  uploadSessionId: string;
  fileId?: string;
  fileName: string;
  mimeType: string;
  size: number;
  createdAt: string;
}

export type OfflineQueueErrorCode =
  | 'FILEFN_QUEUE_LOCKS_UNAVAILABLE'
  | 'FILEFN_QUEUE_STORAGE_UNAVAILABLE'
  | 'FILEFN_QUEUE_DISPOSED'
  | 'FILEFN_QUEUE_INVALID_INPUT'
  | 'FILEFN_QUEUE_NOT_FOUND'
  | 'FILEFN_QUEUE_STALE_GENERATION'
  /** A publication outcome names an attempt that is not the entry's current one. */
  | 'FILEFN_QUEUE_STALE_ATTEMPT'
  /** The current principal is not the partition's; see `OfflineQueueCurrentPrincipal`. */
  | 'FILEFN_QUEUE_PRINCIPAL_MISMATCH'
  | 'FILEFN_QUEUE_PUBLICATION_PENDING'
  /**
   * An `uploadFile` abort came after a tab's upload guard admitted the
   * generation's first request: nothing was removed, and the generation stays provisional
   * and reconcilable under its recorded identity (`details`: entryId,
   * generation, phase).
   */
  | 'FILEFN_QUEUE_UPLOAD_STARTED'
  | 'FILEFN_QUEUE_SUPERSEDED'
  | 'FILEFN_QUEUE_REJECTED'
  | 'FILEFN_QUEUE_FAILED'
  | 'FILEFN_QUEUE_CANCELLED'
  | 'FILEFN_QUEUE_MIGRATION_UNVERIFIED'
  /** Another tab or call is processing the entry; try again once it finishes. */
  | 'FILEFN_QUEUE_BUSY'
  /** Uploads of the generation reached the attempt limit; `reconcile` retries it. */
  | 'FILEFN_QUEUE_RETRY_LIMIT'
  /** Given to an uploader by `assertPrincipal`: the generation is held, so no further request may go out. */
  | 'FILEFN_QUEUE_HELD'
  /**
   * Thrown by an uploader that had no credentials for the queue's principal
   * while it still matched: the generation stays `scope-unconfirmed` under
   * the same key, with no attempt used.
   */
  | 'FILEFN_QUEUE_CREDENTIALS_UNAVAILABLE'
  /** `uploadFile` could not stage offline; `details` is the refused stage result. */
  | 'FILEFN_QUEUE_REFUSED'
  /**
   * `new OfflineSync({ store, client })`: the unscoped pre-0.5 store is never
   * replayed automatically; nothing was read, sent or removed. Use
   * `OfflineQueue.migrateLegacyUpload` with ownership evidence.
   */
  | 'FILEFN_QUEUE_LEGACY_UNSCOPED';

export class OfflineQueueError extends Error {
  constructor(
    readonly code: OfflineQueueErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'OfflineQueueError';
  }
}
