import {
  type OfflineQueueStageInput,
  type OfflineQueueStageResult,
  OfflineQueueError,
  type OfflineQueueHoldResult,
  type OfflineQueueEntry,
  type OfflineQueuePublicationOutcome,
  type OfflineQueueDirectoryHandle,
} from './queue-contract.js';
import type { QueueContext } from './queue-context.js';
import {
  randomId,
  isAbort,
  MISMATCH_REFUSAL,
  type AfterReturn,
  requireId,
  assertQueueKeyPrefix,
  isTerminalPhase,
  snapshot,
  isQuotaError,
  cancelMarker,
  isPlainEnvelope,
  isPublicationCheck,
  strictJson,
  NOT_JSON,
  BUSY,
  isPrincipalMismatch,
  type JournalRecord,
  type Tombstone,
  getDir,
  type JournalRead,
  getFile,
  replayKey,
  type GenerationState,
  toJson,
  JOURNAL_VERSION,
  writeFile,
} from './queue-support.js';
import {
  assertValidExplicitFileId,
  generateFileId,
  derivePendingLocalSource,
  isValidIdempotencyKey,
} from '../upload-manager.js';
import type { PendingLocalSourceMetadata } from '../preprocessing/types.js';

export async function stage(this: QueueContext, input: OfflineQueueStageInput): Promise<OfflineQueueStageResult> {
  return this.stageWith(input, undefined);
}

export async function stageAdmitted(
  this: QueueContext,
  input: Omit<OfflineQueueStageInput, 'hold'>,
  signal: AbortSignal,
): Promise<OfflineQueueStageResult | { status: 'cancelled'; entryId: string; generation: number }> {
  if (this.disposed) throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
  const capability = this.capabilities();
  if (!capability.durable) return { status: 'refused', reason: capability.reason! };
  let abortRun: Promise<boolean> | undefined;
  let listener: (() => void) | undefined;
  // Waiter settlements of the abort's removal: flushed once this call is
  // over, behind a fresh principal check, whenever the abort came.
  const removals: Array<() => void> = [];
  type Admitted = OfflineQueueStageResult | { status: 'cancelled'; entryId: string; generation: number };
  try {
    const result = await this.disclosing<Admitted, Admitted>(async () => {
      const holdId = randomId('hold');
      const lockName = await this.admissionLockName(holdId);
      try {
        return await this.coordinator!.request(lockName, { signal: this.lifetime.signal }, async () => {
          const staged = await this.stageWith(input, holdId);
          if (staged.status !== 'staged') return staged;
          const { entryId, generation } = staged.entry;
          // From the committed staging until this call has returned (its
          // outer fence included), an abort is a lock-ordered request at
          // once. Before the release commits, the admission hold keeps any
          // claim out, so it always removes the generation (and the ending
          // transaction then finds it gone, or reads the abort itself).
          const request = () => {
            abortRun ??= this.abortStagedIn(entryId, generation, (settle) => removals.push(settle));
            void abortRun.catch(() => {});
          };
          listener = request;
          signal.addEventListener('abort', request, { once: true });
          const ended = await this.endAdmission(entryId, generation, holdId, () => signal.aborted);
          if (ended === 'cancelled') return { status: 'cancelled', entryId, generation } as const;
          return staged;
        });
      } catch (error) {
        if (this.disposed && isAbort(error))
          throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
        throw error;
      }
    }, MISMATCH_REFUSAL);
    if (abortRun && result.status === 'staged') {
      const { entryId, generation } = result.entry;
      const run = abortRun;
      // Its outcome (an error may name the phase) passes the fence too.
      return await this.disclosing<Admitted, Admitted>(async () => {
        await run;
        return { status: 'cancelled', entryId, generation } as const;
      }, MISMATCH_REFUSAL);
    }
    // The ending transaction cancelled it itself: the abort's request finds it gone.
    if (abortRun) await abortRun.catch(() => {});
    return result;
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
    for (const settle of removals) this.settleAfterReturn(settle);
  }
}

export async function abortStaged(this: QueueContext, entryId: string, generation: number): Promise<boolean> {
  return this.disclosing((after) => this.abortStagedIn(entryId, generation, after));
}

export async function abortStagedIn(
  this: QueueContext,
  entryId: string,
  generation: number,
  after: AfterReturn,
): Promise<boolean> {
  const removed = await this.transact(
    async (root) => {
      const found = await this.readEntry(root, entryId);
      if (!found || found.record.current.generation !== generation) return null;
      const { record } = found;
      const cur = record.current;
      if (cur.dispatched || (cur.phase !== 'staged' && cur.phase !== 'uploading')) {
        throw new OfflineQueueError(
          'FILEFN_QUEUE_UPLOAD_STARTED',
          'The upload of this generation already started: it is kept for reconciliation',
          { entryId, generation, phase: cur.phase },
        );
      }
      const partitionDir = await this.partitionDir(root);
      await this.noteRemoval(partitionDir, [record]);
      const { tombstones, lastGeneration } = await this.loadMeta(partitionDir);
      await this.removePath(partitionDir, await this.entryKey(entryId), true);
      return { tombstones, lastGeneration, operationId: cur.operationId };
    },
    { disclose: true },
  );
  if (!removed) return false;
  // A claimed step of the removed generation stops (its guard would refuse anyway).
  const running = this.entryControllers.get(entryId);
  if (running?.operationId === removed.operationId) running.controller.abort();
  after(() => this.settleAbsent(entryId, removed.tombstones, removed.lastGeneration));
  return true;
}

/**
 * Ends an admission hold in one partition-lock transaction: cancels the
 * generation when `aborted()` (read inside it), else releases the hold and
 * then announces work. `gone`: the generation was replaced or removed.
 */
export async function endAdmission(
  this: QueueContext,
  entryId: string,
  generation: number,
  holdId: string,
  aborted: () => boolean,
): Promise<'released' | 'cancelled' | 'gone'> {
  return this.disclosing(async (after) => {
    const outcome = await this.transact(
      async (root) => {
        const found = await this.readEntry(root, entryId);
        if (!found || found.record.current.generation !== generation) return { kind: 'gone' } as const;
        const { dir, record } = found;
        const index = record.holds.findIndex((hold) => hold.holdId === holdId && hold.generation === generation);
        if (index < 0) return { kind: 'gone' } as const;
        if (aborted()) {
          // Held since it was staged: nothing ran it, and nothing will.
          const partitionDir = await this.partitionDir(root);
          await this.noteRemoval(partitionDir, [record]);
          const { tombstones, lastGeneration } = await this.loadMeta(partitionDir);
          await this.removePath(partitionDir, await this.entryKey(entryId), true);
          return { kind: 'cancelled', tombstones, lastGeneration } as const;
        }
        record.holds.splice(index, 1);
        await this.writeRecord(dir, record);
        return { kind: 'released' } as const;
      },
      { disclose: true },
    );
    if (outcome.kind === 'cancelled') {
      after(() => this.settleAbsent(entryId, outcome.tombstones, outcome.lastGeneration));
    }
    if (outcome.kind === 'released') this.notifyWork();
    return outcome.kind;
  });
}

export async function admissionLockName(this: QueueContext, holdId: string): Promise<string> {
  return `${await this.partitionLockName()}:admission:${holdId}`;
}

/** Whether the call that took an admission hold still holds its lock. */
export async function admissionLive(this: QueueContext, holdId: string): Promise<boolean> {
  return this.coordinator!.request(
    await this.admissionLockName(holdId),
    { ifAvailable: true },
    async (lock) => lock === null,
  );
}

export async function stageWith(
  this: QueueContext,
  input: OfflineQueueStageInput,
  admissionHoldId: string | undefined,
): Promise<OfflineQueueStageResult> {
  if (this.disposed) throw new OfflineQueueError('FILEFN_QUEUE_DISPOSED', 'Offline queue was disposed');
  const capability = this.capabilities();
  if (!capability.durable) {
    return { status: 'refused', reason: capability.reason! };
  }
  requireId(input.policy, 'policy');
  if (typeof Blob === 'undefined' || !(input.file instanceof Blob)) {
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'file must be a Blob', { field: 'file' });
  }
  assertValidExplicitFileId(input.fileId);
  const fileId = input.fileId ?? generateFileId();
  const entryId = requireId(input.entryId ?? fileId, 'entryId');
  if (input.idempotencyKey !== undefined) assertQueueKeyPrefix(input.idempotencyKey);
  if (input.file.size > this.limits.maxBytes) {
    // More than the partition may ever hold: refused before its bytes are read.
    return this.disclosing<OfflineQueueStageResult>(
      async () => ({
        status: 'refused',
        reason: 'capacity',
        limit: 'bytes',
        usage: await this.transact(async (root) => this.measure(await this.partitionDir(root)), { disclose: true }),
        limits: this.limits,
      }),
      MISMATCH_REFUSAL,
    );
  }
  const bytes = await input.file.arrayBuffer();
  const fileName =
    input.fileName ?? (typeof File !== 'undefined' && input.file instanceof File ? input.file.name : 'blob');
  const mimeType = input.mimeType || input.file.type || 'application/octet-stream';
  return this.disclosing<OfflineQueueStageResult>(
    (after) =>
      this.stageBytes({ ...input, entryId, fileId, fileName, mimeType, admissionHoldId }, bytes, undefined, after),
    MISMATCH_REFUSAL,
  );
}

export async function hold(this: QueueContext, entryId: string, generation: number): Promise<OfflineQueueHoldResult> {
  return this.disclosing(() =>
    this.transact(async (root) => {
      const { dir, record } = await this.requireRecord(root, entryId);
      const phase = record.current.phase;
      if (record.current.generation !== generation) {
        throw new OfflineQueueError('FILEFN_QUEUE_STALE_GENERATION', 'Generation is not current', {
          entryId,
          generation,
          currentGeneration: record.current.generation,
        });
      }
      if (phase === 'publishing') return { status: 'refused', reason: 'publication-started', phase } as const;
      if (isTerminalPhase(phase)) return { status: 'refused', reason: 'final', phase } as const;
      const holdId = randomId('hold');
      record.holds.push({ holdId, generation, operationId: record.current.operationId });
      await this.writeRecord(dir, record);
      return { status: 'held', holdId } as const;
    }),
  );
}

export async function release(
  this: QueueContext,
  entryId: string,
  generation: number,
  holdId: string,
): Promise<boolean> {
  return this.disclosing(() =>
    this.transact(async (root) => {
      const found = await this.readEntry(root, entryId);
      if (!found) return false;
      const { dir, record } = found;
      const index = record.holds.findIndex((hold) => hold.holdId === holdId && hold.generation === generation);
      if (index < 0) return false;
      record.holds.splice(index, 1);
      await this.writeRecord(dir, record);
      return true;
    }).then((released) => {
      if (released) this.notifyWork();
      return released;
    }),
  );
}

export async function list(this: QueueContext): Promise<OfflineQueueEntry[]> {
  return this.disclosing((after) => this.listIn(after));
}

export async function listIn(
  this: QueueContext,
  after: AfterReturn,
  signal?: AbortSignal,
): Promise<OfflineQueueEntry[]> {
  const { records, meta } = await this.transact(
    async (root) => {
      const partitionDir = await this.partitionDir(root);
      return { records: await this.readAllIn(partitionDir), meta: await this.loadMeta(partitionDir) };
    },
    { disclose: true, signal },
  );
  const entries = records
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.entryId.localeCompare(b.entryId))
    .map(snapshot);
  // Observed (waiters, previews) after the result is returned, at the
  // positions read: an older read than one applied since changes nothing.
  const present = new Set(records.map((record) => record.entryId));
  after(() => {
    for (const record of records) this.observe(record, meta.tombstones);
    this.forgetAbsent(present, meta.tombstones, meta.lastGeneration);
  });
  return entries;
}

export async function get(this: QueueContext, entryId: string): Promise<OfflineQueueEntry | null> {
  return this.disclosing(async (after) => {
    const found = await this.read(entryId);
    after(found.settle);
    return found.record ? snapshot(found.record) : null;
  });
}

export function whenSettled(this: QueueContext, entryId: string, generation: number): Promise<OfflineQueueEntry> {
  this.assertUsable();
  const promise = new Promise<OfflineQueueEntry>((resolve, reject) => {
    const list = this.waiters.get(entryId) ?? [];
    // Armed by the next read of the entry (`lookup` below, or the observer).
    list.push({ generation, resolve, reject });
    this.waiters.set(entryId, list);
  });
  this.startObserving();
  void this.lookup(entryId).catch(() => {});
  return promise;
}

export async function cancel(this: QueueContext, entryId: string, generation?: number): Promise<boolean> {
  return this.disclosing((after) => this.cancelIn(entryId, generation, after));
}

export async function cancelIn(
  this: QueueContext,
  entryId: string,
  generation: number | undefined,
  after: AfterReturn,
): Promise<boolean> {
  const removed = await this.transact(
    async (root) => {
      // A cancellation recorded before (and not finished) is finished here.
      const found = await this.readEntry(root, entryId, true);
      if (!found) return null;
      const { record } = found;
      if (generation !== undefined && record.current.generation !== generation) return null;
      if (!found.cancelled && record.current.phase === 'publishing') {
        throw new OfflineQueueError('FILEFN_QUEUE_PUBLICATION_PENDING', 'Reconcile the publication before cancelling', {
          entryId,
          generation: record.current.generation,
        });
      }
      const partitionDir = await this.partitionDir(root);
      const key = await this.entryKey(entryId);
      let cancelled = found.cancelled === true;
      if (!cancelled) {
        try {
          await this.noteRemoval(partitionDir, [record]);
        } catch (error) {
          if (!isQuotaError(error)) throw error;
          if (record.current.phase === 'published') {
            // A published generation needs no bytes: they go first, and its
            // tombstone is then written in the room they leave. Until it is,
            // the journal stays and keeps reporting the publication.
            await this.removePath(found.dir, record.current.dataFile);
            await this.noteRemoval(partitionDir, [record]);
          } else {
            // Out of storage: the cancellation is committed first, in files
            // that take no room. The partition revision is raised (a revision
            // mark), so a preview or listing read before it is never
            // delivered after it; then the generation's cancel marker makes
            // every tab and reload read it as absent (it is never uploaded,
            // verified or published again) while its journal keeps a
            // migration's legacy source and key from being admitted again.
            // If either cannot be created, the generation and its bytes stay.
            try {
              await this.bumpRevision();
              await this.txFence?.();
              await found.dir.getFileHandle(cancelMarker(record.current.operationId), { create: true });
            } catch (markError) {
              if (!isQuotaError(markError)) throw markError;
              throw new OfflineQueueError(
                'FILEFN_QUEUE_STORAGE_UNAVAILABLE',
                'Storage is too full to record the cancellation; the entry and its data are kept',
                { entryId, generation: record.current.generation, reason: 'quota' },
              );
            }
            cancelled = true;
          }
        }
      }
      if (cancelled) {
        try {
          await this.finishCancelled(partitionDir, found.dir, key, record);
        } catch (error) {
          // Recorded: a later cancel, staging or reclamation finishes it.
          if (!isQuotaError(error)) throw error;
        }
      }
      const { tombstones, lastGeneration } = await this.loadMeta(partitionDir);
      if (!cancelled) await this.removePath(partitionDir, key, true);
      // Fenced after the removal: no waiter is settled with the partition's
      // publication results once its principal is no longer current.
      return { tombstones, lastGeneration, operationId: record.current.operationId };
    },
    { disclose: true },
  );
  if (!removed) return false;
  // Only what belonged to the removed generation: a step of a generation
  // staged since (by another tab, say) is left alone, and so are its
  // preview and waiters (the removal's position is older than it).
  const running = this.entryControllers.get(entryId);
  if (running?.operationId === removed.operationId) running.controller.abort();
  // A waiter of a generation published before (and replaced since) still resolves.
  after(() => this.settleAbsent(entryId, removed.tombstones, removed.lastGeneration));
  return true;
}

export async function reconcile(
  this: QueueContext,
  entryId: string,
  generation: number,
  publication?: OfflineQueuePublicationOutcome,
): Promise<OfflineQueueEntry> {
  // A conflict error names the current generation or attempt: it passes the
  // same outer fence as the returned entry.
  return this.disclosing(() => this.reconcileIn(entryId, generation, publication));
}

export async function reconcileIn(
  this: QueueContext,
  entryId: string,
  generation: number,
  publication?: OfflineQueuePublicationOutcome,
): Promise<OfflineQueueEntry> {
  if (
    publication !== undefined &&
    (!isPlainEnvelope(publication) ||
      !isPublicationCheck(publication, ['attemptId']) ||
      typeof publication.attemptId !== 'string')
  ) {
    throw new OfflineQueueError(
      'FILEFN_QUEUE_INVALID_INPUT',
      'publication must be a plain object of published (true or false), attemptId and, when published, result only',
      {
        field: 'publication',
      },
    );
  }
  // The outcome as validated, read once before any wait: a caller reusing
  // its object meanwhile cannot pair one attempt with another's result.
  const confirmed =
    publication === undefined
      ? undefined
      : { published: publication.published === true, attemptId: publication.attemptId as string };
  const confirmedResult = confirmed?.published && publication?.published ? strictJson(publication.result) : undefined;
  if (confirmedResult === NOT_JSON) {
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'publication.result must be JSON', {
      field: 'publication.result',
    });
  }
  const outcome = await this.withEntryLock(entryId, () =>
    this.transact(
      async (root) => {
        const { dir, record } = await this.requireRecord(root, entryId);
        const cur = record.current;
        if (cur.generation !== generation) {
          throw new OfflineQueueError('FILEFN_QUEUE_STALE_GENERATION', 'Generation is not current', {
            entryId,
            generation,
            currentGeneration: cur.generation,
          });
        }
        if (confirmed) {
          if (cur.phase !== 'publishing') {
            if (cur.phase === 'published' && confirmed.published && confirmed.attemptId === cur.publicationAttempt) {
              // Already confirmed: the first result stands and nothing is reported again.
              return { record, changed: false };
            }
            throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'Generation has no unconfirmed publication', {
              entryId,
              phase: cur.phase,
            });
          }
          if (confirmed.attemptId !== cur.publicationAttempt) {
            throw new OfflineQueueError(
              'FILEFN_QUEUE_STALE_ATTEMPT',
              'The outcome is for another publication attempt',
              {
                entryId,
                generation,
                attemptId: confirmed.attemptId,
                currentAttemptId: cur.publicationAttempt,
              },
            );
          }
          if (confirmed.published) {
            cur.phase = 'published';
            cur.publication = confirmedResult === undefined ? {} : { result: confirmedResult };
          } else {
            cur.phase = 'verified';
          }
        } else if (isTerminalPhase(cur.phase)) {
          return { record, changed: false };
        }
        cur.pending = undefined;
        if (!isTerminalPhase(cur.phase)) cur.attempts = 0;
        await this.writeRecord(dir, record);
        return { record, changed: true };
      },
      { disclose: true },
    ),
  );
  if (outcome === BUSY) {
    throw new OfflineQueueError('FILEFN_QUEUE_BUSY', 'The entry is being processed; reconcile it once that finishes', {
      entryId,
      generation,
    });
  }
  if (outcome.changed && outcome.record.current.phase === 'published') await this.emitFor(outcome.record);
  else if (outcome.changed) this.notifyWork();
  await this.observeFenced(outcome.record);
  // A listener or work listener above may have switched the account: the
  // outer fence keeps the outcome in the journal for its owner, and the
  // caller gets no entry.
  return snapshot(outcome.record);
}

export async function stageBytes(
  this: QueueContext,
  input: OfflineQueueStageInput & {
    entryId: string;
    fileId: string;
    fileName: string;
    mimeType: string;
    admissionHoldId?: string;
  },
  bytes: ArrayBuffer,
  migration: { source: string; key?: string; keyShared?: boolean; admissionId?: string } | undefined,
  after: AfterReturn,
): Promise<OfflineQueueStageResult> {
  const localSource = input.localSource ?? derivePendingLocalSource(input.fileName, input.mimeType, bytes.byteLength);
  let outcome;
  try {
    outcome = await this.transact(
      async (root) => {
        let partitionDir: OfflineQueueDirectoryHandle | undefined;
        let result: Awaited<ReturnType<QueueContext['stageIn']>>;
        const quotaRefusal = async () => {
          const usage = partitionDir ? await this.measure(partitionDir) : { entries: 0, bytes: 0 };
          return { status: 'refused', reason: 'capacity', limit: 'quota', usage, limits: this.limits } as const;
        };
        try {
          partitionDir = await this.partitionDir(root);
          result = await this.stageIn(partitionDir, input, bytes, localSource, migration);
        } catch (error) {
          if (!isQuotaError(error)) throw error;
          // Out of storage: the same safe reclamation as for the configured
          // limits (published data and orphans of this partition, never
          // pending or provisional data, nor the entry being staged), then
          // one more admission. Refused (typed) only when that makes no room.
          let freed = false;
          if (partitionDir) {
            try {
              const reclaimed = await this.reclaimIn(partitionDir, true, await this.entryKey(input.entryId));
              freed = reclaimed.removedEntries + reclaimed.removedFiles > 0;
            } catch (reclaimError) {
              if (!isQuotaError(reclaimError)) throw reclaimError;
            }
          }
          if (!freed) {
            result = await quotaRefusal();
          } else {
            try {
              result = await this.stageIn(partitionDir!, input, bytes, localSource, migration);
            } catch (retryError) {
              if (!isQuotaError(retryError)) throw retryError;
              result = await quotaRefusal();
            }
          }
        }
        // Whatever is returned, observed or settled passes the fence after the
        // staging's last storage step (the old data's removal included): after
        // a switch a committed staging stays for its principal, undisclosed.
        return result;
      },
      { disclose: true },
    );
  } catch (error) {
    if (isPrincipalMismatch(error)) return { status: 'refused', reason: 'principal-mismatch' };
    if (isQuotaError(error)) {
      // Out of storage before the partition could even be opened.
      return {
        status: 'refused',
        reason: 'capacity',
        limit: 'quota',
        usage: { entries: 0, bytes: 0 },
        limits: this.limits,
      };
    }
    throw error;
  }
  if (outcome.status !== 'staged') return outcome;
  // A generation staged held is not runnable: its release announces it.
  if (!outcome.holdId) this.notifyWork();
  // A work listener above may have switched the account: the caller's outer
  // fence (`disclosing`) keeps the staging committed for its principal and
  // returns no entry of it. Waiters of the superseded generation settle,
  // and its preview goes, after the result returned.
  const staged = outcome;
  after(() => this.observe(staged.record, staged.tombstones));
  const appHold =
    outcome.holdId && !outcome.record.holds.some((hold) => hold.holdId === outcome.holdId && hold.admission);
  return { status: 'staged', entry: snapshot(outcome.record), ...(appHold ? { holdId: outcome.holdId } : {}) };
}

export async function stageIn(
  this: QueueContext,
  partitionDir: OfflineQueueDirectoryHandle,
  input: OfflineQueueStageInput & { entryId: string; fileId: string; fileName: string; mimeType: string },
  bytes: ArrayBuffer,
  localSource: PendingLocalSourceMetadata,
  migration: { source: string; key?: string; keyShared?: boolean; admissionId?: string } | undefined,
): Promise<
  | Exclude<OfflineQueueStageResult, { status: 'staged' }>
  | { status: 'staged'; record: JournalRecord; holdId: string | undefined; tombstones: Tombstone[] | undefined }
> {
  const key = await this.entryKey(input.entryId);
  if (migration) {
    // Checked in the same transaction as the staging: one admission per legacy upload.
    const { records, cancelled } = await this.scanIn(partitionDir);
    const migrated = records.find((record) => record.migratedFrom === migration.source);
    if (migrated) return { status: 'staged', record: migrated, holdId: undefined, tombstones: undefined };
    if (
      cancelled.some((record) => record.migratedFrom === migration.source) ||
      (await this.loadMeta(partitionDir)).migrated.includes(migration.source)
    ) {
      return { status: 'refused', reason: 'already-migrated' };
    }
  }
  let existingDir = await getDir(partitionDir, key);
  let read: JournalRead = existingDir ? await this.inspectJournal(existingDir) : { state: 'missing' };
  if (existingDir && read.state === 'ok' && read.cancelled) {
    // A cancellation recorded out of storage is finished before the entry is staged again.
    await this.finishCancelled(partitionDir, existingDir, key, read.record);
    existingDir = null;
    read = { state: 'missing' };
  }
  if (read.state === 'foreign' || (read.state === 'ok' && read.record.entryId !== input.entryId)) {
    // A journal this instance cannot own (newer layout or another binding) is never overwritten.
    throw new OfflineQueueError('FILEFN_QUEUE_INVALID_INPUT', 'Entry is owned by another journal', {
      entryId: input.entryId,
    });
  }
  if (existingDir && read.state === 'corrupt') {
    // The remains of a first staging that crashed before its journal committed.
    await this.removePath(partitionDir, key, true);
    existingDir = null;
  }
  const previous = read.state === 'ok' ? read.record : null;
  const currentGeneration = previous?.current.generation ?? 0;
  if (input.expectedGeneration !== undefined && input.expectedGeneration !== currentGeneration) {
    return { status: 'refused', reason: 'generation-conflict', currentGeneration };
  }
  if (previous?.current.phase === 'publishing') {
    return { status: 'refused', reason: 'publication-pending', currentGeneration };
  }
  // A new generation replaces the previous one's data: only bytes actually present are credited.
  const replacedBytes =
    previous && existingDir ? ((await getFile(existingDir, previous.current.dataFile))?.size ?? 0) : 0;
  const refusal = await this.ensureCapacity(partitionDir, existingDir ? 0 : 1, bytes.byteLength - replacedBytes, key);
  if (refusal) return refusal;

  // A replaced published generation keeps reporting published to its
  // waiters, here and in other tabs; a replaced migrated one keeps its
  // legacy source and key from being admitted or taken over again.
  if (previous && (previous.current.phase === 'published' || previous.migratedFrom)) {
    await this.noteRemoval(partitionDir, [previous]);
  }
  const meta = await this.loadMeta(partitionDir);
  const generation = Math.max(meta.lastGeneration, currentGeneration) + 1;
  meta.lastGeneration = generation;
  const operationId = randomId('op');
  let idempotencyKey = replayKey(input.idempotencyKey, operationId);
  let migratedKey: string | undefined;
  if (migration?.key !== undefined && isValidIdempotencyKey(migration.key)) {
    // A legacy upload takes over its own key (no other legacy upload uses
    // it, see migrateLegacyUpload), so a session it completed is reconciled
    // rather than uploaded again, unless a generation of the partition used
    // it: then it gets a fresh key, so it can never be confirmed with
    // another upload's stored version. Recorded only in the journal written
    // below, so a staging that fails takes nothing over.
    const legacyKey = migration.key;
    if (migration.keyShared && !meta.migratedKeys.includes(legacyKey)) {
      // Shared by several legacy uploads: never taken over by any of them,
      // even once the others are gone.
      meta.migratedKeys = [...meta.migratedKeys, legacyKey];
    }
    const taken =
      meta.migratedKeys.includes(legacyKey) ||
      Object.values(await this.scanIn(partitionDir))
        .flat()
        .some(
          (record) =>
            record.migratedKey === legacyKey ||
            record.current.replay.idempotencyKey === legacyKey ||
            record.current.replay.retiredKeys.includes(legacyKey),
        );
    if (!taken) {
      idempotencyKey = legacyKey;
      migratedKey = legacyKey;
    }
  }
  // Written before the journal that uses it, so a generation number is never handed out twice.
  await this.writeMeta(partitionDir, meta);
  const dataFile = `g${generation}.bin`;
  const dir = existingDir ?? (await partitionDir.getDirectoryHandle(key, { create: true }));
  const hooks = this.options.hooks;
  const now = new Date().toISOString();
  const current: GenerationState = {
    generation,
    operationId,
    dataFile,
    fileId: input.fileId,
    policy: input.policy,
    fileName: input.fileName,
    mimeType: input.mimeType,
    size: bytes.byteLength,
    ...(input.metadata !== undefined ? { metadata: toJson(input.metadata) as Record<string, unknown> } : {}),
    localSource: { ...localSource, opfsDataFile: dataFile },
    replay: { idempotencyKey, retiredKeys: [] },
    requires: { verify: Boolean(hooks?.verify), publish: Boolean(hooks?.publish) },
    attempts: 0,
    phase: 'staged',
  };
  const admissionHoldId = (input as { admissionHoldId?: string }).admissionHoldId;
  const holdId = admissionHoldId ?? (input.hold ? randomId('hold') : undefined);
  const record: JournalRecord = {
    journalVersion: JOURNAL_VERSION,
    binding: { ...this.partition, partitionId: await this.partitionId() },
    entryId: input.entryId,
    revision: previous?.revision ?? 0,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
    current,
    // Holds of earlier generations no longer apply.
    holds: holdId
      ? [{ holdId, generation, operationId, ...(admissionHoldId ? { admission: true as const } : {}) }]
      : [],
    ...(migration ? { migratedFrom: migration.source } : {}),
    ...(migration?.admissionId ? { migrationAdmission: migration.admissionId } : {}),
    ...(migratedKey !== undefined ? { migratedKey } : {}),
  };
  try {
    // Data first: a crash before the journal write leaves an orphan file, never a journal without data.
    await writeFile(dir, dataFile, bytes, this.txFence);
    await this.writeRecord(dir, record);
  } catch (error) {
    // Best effort: what is left is an orphan the next reclaim removes.
    await this.removePath(dir, dataFile).catch(() => {});
    if (!existingDir) await this.removePath(partitionDir, key, true).catch(() => {});
    throw error;
  }
  if (previous && previous.current.dataFile !== dataFile) {
    // Best effort: a leftover file is an orphan the next reclaim removes.
    await this.removePath(dir, previous.current.dataFile).catch(() => {});
  }
  return { status: 'staged', record, holdId, tombstones: meta.tombstones };
}
