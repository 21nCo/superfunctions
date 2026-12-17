import {
  type OfflineQueueProcessResult,
  type OfflineQueueProcessAllItem,
  OfflineQueueError,
  type OfflineQueueOperationContext,
  type OfflineQueueDirectoryHandle,
  type OfflineQueuePublicationCheck,
  type OfflineQueuePending,
} from './queue-contract.js';
import {
  STOPPED_MISMATCH,
  STOPPED_ABORTED,
  BUSY,
  isTerminalPhase,
  isPrincipalMismatch,
  type GenerationState,
  generationGone,
  type ScopeResolution,
  type Plan,
  REPLAN,
  raceCallerCallback,
  isAbort,
  snapshot,
  type StepKind,
  invoke,
  errorInfo,
  getFile,
  randomId,
  type JournalRecord,
  raceAbort,
  isGenerationGone,
  abortError,
  isHeld,
  verificationOutcome,
  publicationResult,
  NOT_JSON,
  isPlainEnvelope,
  isPublicationCheck,
  strictJson,
  isCredentialsUnavailable,
  isSessionEnded,
  isPermanentUploadError,
} from './queue-support.js';
import type { QueueContext } from './queue-context.js';
import { isReplayScope, REPLAY_SCOPE_MISMATCH_ERROR } from '../upload-manager.js';
import { decodeFileFnBody, uploadSchemas } from '../client.js';
import type { UploadResult } from '../types.js';

export async function process(
  this: QueueContext,
  entryId: string,
  options: { signal?: AbortSignal } = {},
): Promise<OfflineQueueProcessResult> {
  return this.disclosing(
    () => this.processIn(entryId, options),
    STOPPED_MISMATCH,
    undefined,
    options.signal,
    STOPPED_ABORTED,
  );
}

export async function processIn(
  this: QueueContext,
  entryId: string,
  options: { signal?: AbortSignal },
): Promise<OfflineQueueProcessResult> {
  let deliver!: (result: OfflineQueueProcessResult) => void;
  let fail!: (error: unknown) => void;
  const result = new Promise<OfflineQueueProcessResult>((resolve, reject) => {
    deliver = resolve;
    fail = reject;
  });
  const started: Promise<unknown>[] = [];
  this.withEntryLock(entryId, async () => {
    try {
      deliver(await this.runPipeline(entryId, options.signal, started));
    } catch (error) {
      fail(error);
    }
    // A hook or upload that ignored its abort may still take effect: no other
    // call or tab may reconcile or rerun the step until it settles.
    await Promise.allSettled(started);
  }).then((value) => {
    if (value === BUSY) deliver({ status: 'busy' });
  }, fail);
  return result;
}

export async function processAll(
  this: QueueContext,
  options: { signal?: AbortSignal } = {},
): Promise<OfflineQueueProcessAllItem[]> {
  return this.disclosing(
    () => this.processAllIn(options),
    undefined,
    undefined,
    options.signal,
    () => [],
  );
}

export async function processAllIn(
  this: QueueContext,
  options: { signal?: AbortSignal },
): Promise<OfflineQueueProcessAllItem[]> {
  // Listed under the pass signal: a pass stopped while the listing's
  // principal check stalls frees the partition lock at once.
  const entries = await this.disclosing(
    (after) => this.listIn(after, options.signal),
    undefined,
    undefined,
    options.signal,
  );
  const results: OfflineQueueProcessAllItem[] = [];
  const mismatch = () =>
    new OfflineQueueError('FILEFN_QUEUE_PRINCIPAL_MISMATCH', "The current principal is not this queue's");
  for (const entry of entries) {
    this.assertUsable();
    if (options.signal?.aborted) break;
    if (isTerminalPhase(entry.phase) && entry.phase !== 'published') continue;
    if (entry.phase !== 'published' && entry.holds.length > 0) {
      results.push({ entryId: entry.entryId, result: { status: 'provisional', entry, reason: 'held' } });
      continue;
    }
    let result: OfflineQueueProcessResult;
    try {
      // An entry at its retry limit is reported (`retry-limit`) without another upload.
      result = await this.process(entry.entryId, options);
    } catch (error) {
      if (this.state.disposed || isPrincipalMismatch(error)) throw error;
      results.push({ entryId: entry.entryId, error: error instanceof Error ? error : new Error(String(error)) });
      continue;
    }
    if (result.status === 'stopped') {
      if (result.reason === 'principal-mismatch') throw mismatch();
      break;
    }
    // A published entry listed here was reported when it was published: only
    // a newer generation (or one another tab holds) is reported again.
    const sameCleanup =
      entry.phase === 'published' && result.status === 'published' && result.entry.generation === entry.generation;
    if (!sameCleanup) results.push({ entryId: entry.entryId, result });
  }
  // Each result passed a fence when it was made; the batch passes the outer
  // one, so an entry's error after a switch does not return the others.
  return results;
}

/**
 * The upload's guard before each request: the principal (`guardPrincipal`),
 * then, under the partition lock, that the generation is still current and
 * not held. A hold taken by any tab therefore stops every later request
 * of an upload already running (FILEFN_QUEUE_HELD); a request this guard
 * admitted before the hold committed still goes out (the lock is not held
 * across the network). The upload resumes under the same key once released.
 * With `admit` (the uploader's `assertPrincipal`, called right before a
 * request is sent), the first admission marks the generation `dispatched`
 * in the same transaction, before the request goes out: from then on an
 * `uploadFile` abort keeps it (FILEFN_QUEUE_UPLOAD_STARTED); before, it
 * removes it and this guard finds it gone. If the final principal and
 * signal check after that commit refuses, nothing is sent and the mark is
 * withdrawn (`withdrawDispatch`). Without `admit` (`checkPrincipal`, e.g.
 * before credentials resolve), nothing is written.
 */
export async function guardUpload(
  this: QueueContext,
  entryId: string,
  planned: GenerationState,
  signal: AbortSignal,
  admit: boolean,
): Promise<void> {
  await this.guardPrincipal(signal);
  let admissions: { active: number; passed: boolean; mark?: number } | undefined;
  if (admit) {
    admissions = this.stepAdmissions.get(planned) ?? { active: 0, passed: false };
    this.stepAdmissions.set(planned, admissions);
    admissions.active += 1;
  }
  // A refusal after the admission committed (an account switch or a stop
  // as the coordinator returns) sends nothing: the mark is withdrawn.
  const refused = async (error: unknown): Promise<never> => {
    if (admissions) {
      admissions.active -= 1;
      if (admissions.mark !== undefined) await this.withdrawDispatch(entryId, planned, admissions);
    }
    throw error;
  };
  const state = await this.transact(
    async (root) => {
      const found = await this.readEntry(root, entryId);
      const cur = found?.record.current;
      if (!found || cur!.generation !== planned.generation || cur!.operationId !== planned.operationId) return 'gone';
      if (found.record.holds.some((hold) => hold.operationId === planned.operationId)) return 'held';
      if (admit && !cur!.dispatched) {
        cur!.dispatched = true;
        await this.writeRecord(found.dir, found.record);
        admissions!.mark = found.record.revision;
      }
      return 'ok';
    },
    { signal },
  ).catch(refused);
  if (state === 'gone') await refused(generationGone(entryId, planned.generation));
  if (state === 'held') {
    await refused(
      new OfflineQueueError(
        'FILEFN_QUEUE_HELD',
        'The generation is held: no further upload request is sent until released',
        {
          entryId,
          generation: planned.generation,
        },
      ),
    );
  }
  // The principal and the signal are checked again before the request
  // goes out (a coordinator may return after a switch or a stop).
  await this.guardPrincipal(signal).catch(refused);
  if (admissions) {
    admissions.passed = true;
    admissions.active -= 1;
  }
}

/**
 * Withdraws the `dispatched` mark of an admission refused before its
 * request went out, so an abort still removes the generation. Only while
 * the journal record is still the one that admission wrote (`revision`):
 * any other upload step, in any tab, journals its claim before it can
 * send, so no request can have gone out under the mark; after any other
 * write the mark stays. Within the step, a sibling admission (a custom
 * uploader may admit requests in parallel) skips the write once marked:
 * the mark stays while one is still running (the last to refuse withdraws
 * it) or after one passed, read in the same transaction, so a sibling that
 * starts later finds no mark and writes its own. It writes only this instance's own partition and
 * restores the state before the admission, so it runs after an account
 * switch too (`anyPrincipal`). A disposed queue, or a failed write, leaves
 * the mark: an abort then keeps the generation, as after a send.
 */
export async function withdrawDispatch(
  this: QueueContext,
  entryId: string,
  planned: GenerationState,
  admissions: { active: number; passed: boolean; mark?: number },
): Promise<void> {
  try {
    await this.transact(
      async (root) => {
        const revision = admissions.mark;
        if (revision === undefined || admissions.passed || admissions.active > 0) return;
        const found = await this.readEntry(root, entryId);
        const cur = found?.record.current;
        if (
          !found ||
          found.record.revision !== revision ||
          cur!.operationId !== planned.operationId ||
          !cur!.dispatched
        )
          return;
        delete cur!.dispatched;
        await this.writeRecord(found.dir, found.record);
        admissions.mark = undefined;
      },
      { anyPrincipal: true },
    );
  } catch {
    // The mark stays: an abort then keeps the generation, as after a send.
  }
}

export async function runPipeline(
  this: QueueContext,
  entryId: string,
  signal: AbortSignal | undefined,
  started: Promise<unknown>[],
): Promise<OfflineQueueProcessResult> {
  // The uploader's current replay scope, resolved outside the partition
  // lock (it may run app code) when an upload step needs it, for that
  // step's generation and operation only: a replacement or re-plan
  // resolves it again.
  let bound: ScopeResolution | undefined;
  for (;;) {
    let plan: Plan;
    try {
      if (signal?.aborted) throw abortError();
      plan = await this.transact((root) => this.planStep(root, entryId, signal, started, bound), { signal });
      if (plan.kind === 'resolve-scope') {
        const resolved = await this.resolveReplayScope(signal);
        bound = { ...resolved, for: { generation: plan.generation, operationId: plan.operationId } };
        continue;
      }
    } catch (error) {
      const stopped = this.stoppedResult(error, signal);
      if (stopped) return stopped;
      throw error;
    }
    // A result returns entry data only after the fence that follows the
    // last listener or waiter its pass ran (see disclosePass).
    if (plan.kind === 'done') return this.disclosePass(plan.result, signal);
    if (plan.kind === 'continue') continue;
    const outcome = await this.finishStep(entryId, plan, signal);
    // A finished step's resolution is not reused: a fresh key after a
    // failure, or a mapping changed during the step, is resolved again.
    bound = undefined;
    // Replaced or removed by another tab or call: entry-local, so the entry
    // is planned again (its new generation, or not-found) and the pass goes on.
    if (outcome === REPLAN || (plan.kind === 'upload' && outcome?.status === 'superseded')) continue;
    if (outcome) return this.disclosePass(outcome, signal);
  }
}

/**
 * Resolves the uploader's replay scope for the partition's principal,
 * behind a principal fence before and after. A principal mismatch (a
 * fence, or a resolver that rejects with an OfflineQueueError
 * FILEFN_QUEUE_PRINCIPAL_MISMATCH), an abort or a disposal stops the pass
 * (thrown: no attempt is used and no waiter settles); any other rejection,
 * or a value that is not a scope, is returned as the step's error: nothing
 * is sent and the generation stays provisional.
 */
export async function resolveReplayScope(
  this: QueueContext,
  signal: AbortSignal | undefined,
): Promise<{ scope: string } | { error: unknown }> {
  const uploader = this.options.uploader;
  await this.discloseFence(signal);
  let scope: unknown;
  let refused: { error: unknown } | undefined;
  try {
    // Raced with the pass and the queue's lifetime (`raceCallerCallback`):
    // a resolver that never settles (or ignores its signal) cannot keep the
    // entry lock after an abort or disposal; its late result is discarded.
    scope = await raceCallerCallback(
      (raced) => uploader.replayScope!.call(uploader, this.partition.principal, raced),
      [signal, this.lifetime.signal],
    );
  } catch (error) {
    // The resolver says the credentials act for another principal: the pass
    // stops, as when the principal check below fails.
    if (this.state.disposed || signal?.aborted || isPrincipalMismatch(error)) throw error;
    // Any other refusal (no account for the principal, an unconfirmed
    // scope) is this generation's outcome, not the pass's.
    refused = { error };
  }
  await this.discloseFence(signal);
  if (refused) return refused;
  if (!isReplayScope(scope)) {
    return {
      error: Object.assign(new Error('The uploader resolved no replay scope'), {
        code: 'FILEFN_REPLAY_SCOPE_UNCONFIRMED',
      }),
    };
  }
  return { scope };
}

/**
 * The entry-free result of a pass stopped by a principal mismatch, or by an
 * abort while the queue's lifetime or `signal` (the call's or pass's signal,
 * or a step's controller, which follows both) has aborted; null for any
 * other error. An AbortError that an uploader, hook or other app callback
 * raised by itself (its own timeout controller, say) while none of those
 * signals aborted is not a stop: it is that generation's error (a step
 * records it as a retryable failure) and the pass goes on. Throws
 * FILEFN_QUEUE_DISPOSED once disposed.
 */
export function stoppedResult(
  this: QueueContext,
  error: unknown,
  signal: AbortSignal | undefined,
): OfflineQueueProcessResult | null {
  this.assertUsable();
  if (isPrincipalMismatch(error)) return { status: 'stopped', reason: 'principal-mismatch' };
  if (isAbort(error) && (this.lifetime.signal.aborted || signal?.aborted === true))
    return { status: 'stopped', reason: 'aborted' };
  return null;
}

/** Aborts when the queue is disposed, the caller's signal aborts or the entry is cancelled; `release` detaches it. */
export function stepController(
  this: QueueContext,
  entryId: string,
  operationId: string,
  signal: AbortSignal | undefined,
): { controller: AbortController; release: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (this.lifetime.signal.aborted || signal?.aborted) controller.abort();
  this.lifetime.signal.addEventListener('abort', onAbort, { once: true });
  signal?.addEventListener('abort', onAbort, { once: true });
  const running = { operationId, controller };
  this.entryControllers.set(entryId, running);
  return {
    controller,
    release: () => {
      this.lifetime.signal.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', onAbort);
      if (this.entryControllers.get(entryId) === running) this.entryControllers.delete(entryId);
      // The step is over: a helper or signal a hook kept from it is dead.
      controller.abort();
    },
  };
}

export function operationContext(
  this: QueueContext,
  entryId: string,
  cur: GenerationState,
  signal: AbortSignal,
): OfflineQueueOperationContext {
  return {
    partition: this.partition,
    entryId,
    generation: cur.generation,
    operationId: cur.operationId,
    fileId: cur.upload?.fileId ?? cur.fileId,
    versionId: cur.upload?.versionId ?? '',
    ...(cur.publicationAttempt ? { publicationAttemptId: cur.publicationAttempt } : {}),
    signal,
    assertPrincipal: () => this.guardPrincipal(signal),
  };
}

/**
 * Decides the next step under the partition lock, which the transaction
 * entered only after checking the principal. Every write passes the
 * transaction's fence right before it commits, and an upload or hook starts
 * only after the claim it needs is journaled and the fence passed again,
 * in the same turn as that last check: nothing is written or started once
 * the caller's signal aborts, the queue is disposed or the principal
 * changes.
 */
export async function planStep(
  this: QueueContext,
  root: OfflineQueueDirectoryHandle,
  entryId: string,
  signal: AbortSignal | undefined,
  started: Promise<unknown>[],
  bound: ScopeResolution | undefined,
): Promise<Plan> {
  const found = await this.readEntry(root, entryId);
  if (!found) {
    const meta = await this.loadMeta(await this.partitionDir(root));
    await this.state.txFence!();
    // Its absence is an observation like any other (`settleAbsent`).
    await this.assertPrincipal(signal ?? this.lifetime.signal);
    this.assertUsable();
    if (signal?.aborted) throw abortError();
    this.settleAbsent(entryId, meta.tombstones, meta.lastGeneration);
    return { kind: 'done', result: { status: 'not-found' } };
  }
  const { dir, record } = found;
  const cur = record.current;
  // Whatever a pass returns, reports or settles passes the fence first, so
  // nothing read is disclosed once the principal changed or the pass stopped.
  const finish = async (result: OfflineQueueProcessResult, emit = false): Promise<Plan> => {
    await this.state.txFence!();
    if (emit) await this.emitFor(record, signal);
    await this.observeFenced(record, undefined, signal);
    return { kind: 'done', result };
  };
  const provisional = (reason: Extract<OfflineQueueProcessResult, { status: 'provisional' }>['reason'], emit = false) =>
    finish({ status: 'provisional', entry: snapshot(record), reason }, emit);
  // An admission hold whose staging call is gone (returned, disposed, its
  // tab closed) no longer applies: dropped here, durably, before planning.
  const dead: string[] = [];
  for (const hold of record.holds) {
    if (hold.admission && !(await this.admissionLive(hold.holdId))) dead.push(hold.holdId);
  }
  if (dead.length > 0) {
    record.holds = record.holds.filter((hold) => !dead.includes(hold.holdId));
    await this.writeRecord(dir, record);
  }
  if (record.holds.some((hold) => hold.operationId === cur.operationId) && cur.phase !== 'published') {
    return provisional('held');
  }
  const hooks = this.options.hooks;
  const write = (): Promise<void> => this.writeRecord(dir, record);
  // This instance's hooks join the generation's requirements, journaled at
  // once (before any step, reconciliation included, can move the generation
  // on), so an instance without one of them never skips that step later.
  const adopt = {
    verify: !cur.requires.verify && Boolean(hooks?.verify),
    publish: !cur.requires.publish && Boolean(hooks?.publish),
  };
  if ((adopt.verify || adopt.publish) && !isTerminalPhase(cur.phase)) {
    cur.requires.verify ||= adopt.verify;
    cur.requires.publish ||= adopt.publish;
    await write();
  }
  // A required verifier that no hook has satisfied yet (the generation was
  // verified, or its publication started, while none was required).
  const verifyOwed = cur.requires.verify && cur.verification?.byHook !== true;
  const start = async (kind: StepKind, run: (controller: AbortController) => Promise<unknown>): Promise<Plan> => {
    await this.state.txFence!();
    // Same turn as the check: the work starts only for the partition's principal.
    const { controller, release } = this.stepController(entryId, cur.operationId, signal);
    const running = invoke(() => run(controller));
    started.push(running.catch(() => {}));
    return { kind, record: structuredClone(record), controller, release, running };
  };
  // Verified without a hook while none was required: a verifier that is
  // required now runs before publication.
  const reverify = cur.phase === 'verified' && verifyOwed;
  switch (reverify ? 'uploaded' : cur.phase) {
    case 'staged':
    case 'uploading': {
      if (cur.attempts >= this.maxUploadAttempts) {
        if (cur.pending?.reason !== 'retry-limit') {
          // Durable and reported once, so listeners, waiters and other tabs see it.
          cur.pending = {
            stage: 'upload',
            reason: 'retry-limit',
            ...(cur.error ? { message: cur.error.message } : {}),
          };
          await write();
          return provisional('retry-limit', true);
        }
        return provisional('retry-limit');
      }
      // The replay identity's account scope: journaled once, below, in the
      // write that claims the first upload step, and only compared after.
      // A resolution made for another generation or operation never applies.
      const scoped =
        bound && bound.for.generation === cur.generation && bound.for.operationId === cur.operationId
          ? bound
          : undefined;
      if (this.options.uploader.replayScope && !scoped) {
        return { kind: 'resolve-scope', generation: cur.generation, operationId: cur.operationId };
      }
      if (scoped) {
        const differs = 'scope' in scoped && cur.replay.scope !== undefined && cur.replay.scope !== scoped.scope;
        if ('error' in scoped || differs) {
          // Nothing is sent, and no attempt is used: provisional under the
          // same key and scope until the resolver returns the journaled
          // scope (a later pass resumes it by itself).
          const info = errorInfo(
            'error' in scoped
              ? scoped.error
              : Object.assign(
                  new Error("The replay account's scope differs from the one journaled with the generation"),
                  {
                    code: REPLAY_SCOPE_MISMATCH_ERROR,
                  },
                ),
          );
          const changed =
            cur.pending?.reason !== 'scope-unconfirmed' ||
            cur.error?.code !== info.code ||
            cur.error?.message !== info.message;
          if (changed) {
            cur.error = info;
            cur.pending = { stage: 'upload', reason: 'scope-unconfirmed', message: info.message };
            await write();
          }
          return provisional('scope-unconfirmed', changed);
        }
      }
      const blob = await getFile(dir, cur.dataFile);
      if (!blob) {
        cur.phase = 'failed';
        cur.error = { code: 'FILEFN_QUEUE_DATA_MISSING', message: 'Staged data is missing' };
        await write();
        return provisional('failed', true);
      }
      const file = new File([await blob.arrayBuffer()], cur.fileName, { type: cur.mimeType });
      cur.phase = 'uploading';
      cur.claim = { instanceId: this.instanceId, at: new Date().toISOString() };
      // `dispatched` is set by the guard's first admission, not here: an
      // uploadFile abort ordered before it (by the partition lock) still
      // removes the generation, and the guard then sends nothing.
      if (scoped && 'scope' in scoped && cur.replay.scope === undefined) cur.replay.scope = scoped.scope;
      if (cur.pending?.reason === 'scope-unconfirmed') cur.pending = undefined;
      await write();
      return start('upload', (controller) =>
        this.options.uploader.upload({
          policy: cur.policy,
          file,
          fileName: cur.fileName,
          metadata: cur.metadata,
          fileId: cur.fileId,
          idempotencyKey: cur.replay.idempotencyKey,
          signal: controller.signal,
          assertPrincipal: () => this.guardUpload(entryId, cur, controller.signal, true),
          checkPrincipal: () => this.guardUpload(entryId, cur, controller.signal, false),
          ...(cur.replay.scope !== undefined ? { replayScope: cur.replay.scope } : {}),
        }),
      );
    }
    case 'uploaded':
    case 'verifying': {
      // A verification that started (here or in another instance) is always required.
      const needsVerify = cur.requires.verify || cur.phase === 'verifying';
      if (needsVerify && !hooks?.verify) return provisional('hook-unavailable');
      if (!needsVerify) {
        cur.phase = 'verified';
        cur.verification = { verified: true, byHook: false };
        await write();
        return { kind: 'continue' };
      }
      cur.phase = 'verifying';
      cur.requires.verify = true;
      await write();
      const verify = hooks!.verify!;
      return start('verify', (controller) => verify(this.operationContext(entryId, cur, controller.signal)));
    }
    case 'verified': {
      if (cur.requires.publish && !hooks?.publish) return provisional('hook-unavailable');
      if (!cur.requires.publish) {
        cur.phase = 'published';
        cur.publication = {};
        await write();
        await this.state.txFence!();
        await this.emitFor(record, signal);
        return { kind: 'continue' };
      }
      // Recorded before the hook runs, so a crash leaves it unconfirmed rather than unpublished.
      cur.phase = 'publishing';
      cur.publicationAttempt = randomId('pub');
      cur.pending = undefined;
      await write();
      const publish = hooks!.publish!;
      return start('publish', (controller) => publish.run(this.operationContext(entryId, cur, controller.signal)));
    }
    case 'publishing': {
      const publish = hooks?.publish;
      if (publish?.reconcile) {
        // Settles the earlier attempt without a new one; `published: false`
        // reopens it at verified, where an owed verifier runs first.
        return start('reconcile-publication', (controller) =>
          publish.reconcile!(this.operationContext(entryId, cur, controller.signal)),
        );
      }
      if (publish?.idempotent && !verifyOwed) {
        // Each run is an attempt of its own (the operation ID stays): an
        // outcome established for an earlier run never settles this one.
        cur.publicationAttempt = randomId('pub');
        cur.pending = undefined;
        await write();
        return start('publish', (controller) => publish.run(this.operationContext(entryId, cur, controller.signal)));
      }
      // Not run again: either the hook is not idempotent, or a verifier is
      // now required that never ran, and another attempt would publish
      // unverified. The earlier attempt is settled by `reconcile` first.
      if (cur.pending?.reason !== 'needs-reconcile') {
        cur.pending = { stage: 'publication', reason: 'needs-reconcile' };
        await write();
      }
      return provisional('needs-reconcile');
    }
    case 'published':
      if (!cur.dataRemoved) {
        await this.removePath(dir, cur.dataFile);
        cur.dataRemoved = true;
        await write();
      }
      return finish({ status: 'published', entry: snapshot(record) });
    case 'rejected':
      return provisional('rejected');
    default:
      return provisional('failed');
  }
}

/** Waits for a started step and journals its outcome. Returns null to continue the pipeline. */
export async function finishStep(
  this: QueueContext,
  entryId: string,
  plan: Extract<Plan, { record: JournalRecord }>,
  signal: AbortSignal | undefined,
): Promise<OfflineQueueProcessResult | null | typeof REPLAN> {
  const { record, controller } = plan;
  let value: unknown;
  try {
    value = await raceAbort(plan.running, controller.signal);
  } catch (error) {
    // The step's own generation was replaced (a guard found it gone) or
    // cancelled (its controller aborted while neither the queue nor the
    // caller's pass stopped): nothing is recorded for it, no attempt is
    // used, and the pass goes on.
    if (
      !this.state.disposed &&
      !signal?.aborted &&
      !isPrincipalMismatch(error) &&
      (isGenerationGone(error) || controller.signal.aborted)
    ) {
      return REPLAN;
    }
    // Stopped (the queue, the pass or the step's controller aborted), or the
    // principal changed: nothing is recorded or returned. An AbortError the
    // uploader or hook raised by itself while none of those aborted falls
    // through to recordFailure: a retryable failure of this generation.
    const stopped = this.stoppedResult(
      controller.signal.aborted && !isPrincipalMismatch(error) ? abortError() : error,
      controller.signal,
    );
    if (stopped) return stopped;
    // A hold stopped the upload between requests: no attempt is used, and
    // the next step reports it held.
    if (plan.kind === 'upload' && isHeld(error)) return null;
    return this.recordFailure(entryId, plan, error, signal);
  } finally {
    plan.release();
  }
  switch (plan.kind) {
    case 'upload': {
      // The transport's decoder and schema (see `FileFnResult`): only a
      // success naming a stored file and version confirms anything.
      const decoded = decodeFileFnBody(value, uploadSchemas.stored);
      if (decoded.kind !== 'ok') return this.recordFailure(entryId, plan, decoded.error, signal);
      const result: UploadResult = { fileId: decoded.data.fileId, versionId: decoded.data.versionId };
      if (result.fileId !== record.current.fileId) {
        return this.commit(
          entryId,
          record,
          signal,
          (state) => {
            state.phase = 'failed';
            state.error = { code: 'FILEFN_CLIENT_FILE_ID_MISMATCH', message: 'Server stored a different fileId' };
            state.claim = undefined;
          },
          'failed',
        );
      }
      return this.commit(entryId, record, signal, (state) => {
        state.phase = 'uploaded';
        state.upload = { fileId: result.fileId, versionId: result.versionId };
        state.pending = undefined;
        state.error = undefined;
        state.claim = undefined;
      });
    }
    case 'verify': {
      const outcome = verificationOutcome(value);
      if (outcome === null) {
        // Outside the hook's contract (extra keys, a class instance, a
        // non-string reason, ...): it decides nothing, so the generation
        // stays provisional and is verified again.
        return this.recordFailure(
          entryId,
          plan,
          new Error('verify resolved with a value that decides nothing'),
          signal,
        );
      }
      if (outcome.verified === true) {
        return this.commit(entryId, record, signal, (state) => {
          state.phase = 'verified';
          state.verification = { verified: true, byHook: true };
          state.pending = undefined;
        });
      }
      if (outcome?.verified === false) {
        return this.commit(
          entryId,
          record,
          signal,
          (state) => {
            state.phase = 'rejected';
            state.verification = { verified: false, reason: outcome.reason, byHook: true };
            state.pending = undefined;
          },
          'rejected',
        );
      }
      return this.recordFailure(entryId, plan, new Error('verify returned no outcome'), signal);
    }
    case 'publish': {
      const publication = publicationResult(value);
      if (publication === NOT_JSON) {
        // Outside the hook's contract: it confirms nothing.
        return this.recordFailure(
          entryId,
          plan,
          new Error('publish resolved with a value that confirms nothing'),
          signal,
        );
      }
      return this.commit(entryId, record, signal, (state) => {
        state.phase = 'published';
        state.publication = publication;
        state.pending = undefined;
      });
    }
    case 'reconcile-publication': {
      // Only a plain check object of the documented keys counts (see isPublicationCheck).
      const check =
        isPlainEnvelope(value) && isPublicationCheck(value)
          ? (value as unknown as OfflineQueuePublicationCheck)
          : undefined;
      const checked = check?.published === true ? strictJson(check.result) : undefined;
      if (check?.published === true && checked !== NOT_JSON) {
        return this.commit(entryId, record, signal, (state) => {
          state.phase = 'published';
          state.publication = checked === undefined ? {} : { result: checked };
          state.pending = undefined;
        });
      }
      if (check?.published === false) {
        return this.commit(entryId, record, signal, (state) => {
          state.phase = 'verified';
          state.pending = undefined;
        });
      }
      return this.recordFailure(entryId, plan, new Error('reconcile returned no outcome'), signal);
    }
  }
}

/**
 * Journals a failed step. An upload's confirmed session end retires its key
 * for a fresh one; a permanent refusal fails the generation; anything else
 * leaves it provisional (`ambiguous`) under the same identity. Failed and
 * ambiguous uploads count towards the attempt limit.
 */
export async function recordFailure(
  this: QueueContext,
  entryId: string,
  plan: Extract<Plan, { record: JournalRecord }>,
  error: unknown,
  signal: AbortSignal | undefined,
): Promise<OfflineQueueProcessResult | null> {
  const info = errorInfo(error);
  if (plan.kind === 'upload') {
    if (isCredentialsUnavailable(error)) {
      // Like a scope that did not resolve: no attempt is used and no waiter
      // settles; the same key is replayed once credentials are back.
      return this.commit(
        entryId,
        plan.record,
        signal,
        (state) => {
          state.pending = { stage: 'upload', reason: 'scope-unconfirmed', message: info.message };
          state.error = info;
          state.claim = undefined;
        },
        'scope-unconfirmed',
      );
    }
    if (isSessionEnded(error)) {
      // Confirmed final: a fresh key is journaled before the next request uses it.
      return this.commit(entryId, plan.record, signal, (state) => {
        state.replay.retiredKeys.push(state.replay.idempotencyKey);
        state.replay.idempotencyKey = randomId('idem');
        state.phase = 'staged';
        state.attempts += 1;
        state.error = info;
        state.pending = undefined;
        state.claim = undefined;
      });
    }
    if (isPermanentUploadError(error)) {
      return this.commit(
        entryId,
        plan.record,
        signal,
        (state) => {
          state.phase = 'failed';
          state.attempts += 1;
          state.error = info;
          state.claim = undefined;
        },
        'failed',
      );
    }
  }
  const stage: OfflineQueuePending['stage'] =
    plan.kind === 'upload' ? 'upload' : plan.kind === 'verify' ? 'verification' : 'publication';
  const result = await this.commit(
    entryId,
    plan.record,
    signal,
    (state) => {
      state.pending = { stage, reason: 'ambiguous', message: info.message };
      if (plan.kind === 'upload') {
        state.attempts += 1;
        state.error = info;
      }
    },
    'ambiguous',
  );
  return result ?? { status: 'superseded' };
}

/**
 * Applies `mutate` only if the entry is still at the planned generation,
 * operation, phase and publication attempt, behind the transaction's fence
 * (the current principal is the partition's, and neither the queue nor the
 * caller's pass has stopped, right before the write commits). A newer
 * generation is never touched by an older one's result; a stopped or
 * switched pass records nothing and returns no entry, leaving the outcome
 * for the next live pass to replay or reconcile. Returns null to continue
 * the pipeline, or the result.
 */
export async function commit(
  this: QueueContext,
  entryId: string,
  planned: JournalRecord,
  signal: AbortSignal | undefined,
  mutate: (state: GenerationState) => void,
  stopReason?: 'rejected' | 'failed' | 'ambiguous' | 'scope-unconfirmed',
): Promise<OfflineQueueProcessResult | null> {
  let written: JournalRecord | null;
  try {
    written = await this.transact(
      async (root) => {
        const found = await this.readEntry(root, entryId);
        if (!found) return null;
        const cur = found.record.current;
        if (
          cur.generation !== planned.current.generation ||
          cur.operationId !== planned.current.operationId ||
          // The step's claim: an outcome recorded meanwhile (an explicit reconcile) is never overwritten.
          cur.phase !== planned.current.phase ||
          cur.publicationAttempt !== planned.current.publicationAttempt
        ) {
          return null;
        }
        mutate(cur);
        await this.writeRecord(found.dir, found.record);
        return found.record;
      },
      { signal, disclose: true },
    );
  } catch (error) {
    const stopped = this.stoppedResult(error, signal);
    if (stopped) return stopped;
    throw error;
  }
  if (!written) return { status: 'superseded' };
  await this.emitFor(written, signal);
  await this.observeFenced(written, undefined, signal);
  return stopReason ? { status: 'provisional', entry: snapshot(written), reason: stopReason } : null;
}
