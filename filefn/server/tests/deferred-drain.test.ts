import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createFileFn,
  createProcessingJobHandler,
  createProcessingService,
  drainDeferredWork,
  type DeferredDrainOptions,
  type DeferredDrainResult,
  type FileFn,
  type ProcessingJobHandler,
  type Processor,
} from '../src/index.js';
import { createBackgroundScheduler } from '../src/runtime.js';
import { uploadText } from './local-storage-harness.js';

/** Both requests claim the same request id: scoping must not rely on it. */
const ctx = { principalId: 'owner', tenantId: 'tenant', requestId: 'same_request_id' };

let rootDir: string;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), 'filefn-deferred-drain-'));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

function createGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/**
 * One request's FileFn: created per request as a Worker does, with its own
 * `runtime.defer` hook, over the database and storage every request shares.
 * Its processor waits on `gate`, and its metric sink defers a slow write.
 */
function requestScope(shared: { database: ReturnType<typeof memoryAdapter>; rootDir: string }, name: string, processorError?: string) {
  const gate = createGate();
  const deferred: Promise<unknown>[] = [];
  const state = { processed: [] as string[], metrics: [] as string[], processingOk: [] as (boolean | undefined)[] };
  const processor: Processor = {
    name: `gated-${name}`,
    supportedMimeTypes: ['text/plain'],
    async process(input, getData) {
      await gate.promise;
      if (processorError) throw new Error(processorError);
      const source = new TextDecoder().decode(await getData());
      state.processed.push(source);
      return {
        success: true,
        artifacts: [{
          kind: 'uppercase',
          data: new TextEncoder().encode(source.toUpperCase()),
          mimeType: 'text/plain',
          storageKey: `${input.storageKey}.uppercase`,
        }],
      };
    },
  };
  const fileFn = createFileFn({
    database: shared.database,
    storage: createLocalStorageAdapter({ rootDir: shared.rootDir }),
    namespace: 'deferred_drain',
    policies: [{ name: 'note', contentTypes: ['text/plain'], visibility: 'private' }],
    processing: { enabled: true, processors: [processor] },
    observability: {
      metrics: {
        async record(metric) {
          // A deferred write that outlasts the processing that triggered it.
          await new Promise((resolve) => setTimeout(resolve, 20));
          state.metrics.push(metric.kind);
          if (metric.kind === 'filefn.processing') state.processingOk.push(metric.ok);
        },
      },
    },
    runtime: {
      defer(work) {
        deferred.push(work);
      },
    },
  });
  return { fileFn, handler: createProcessingJobHandler(fileFn), gate, deferred, state };
}

function twoRequests() {
  const shared = { database: memoryAdapter(), rootDir };
  return { a: requestScope(shared, 'a'), b: requestScope(shared, 'b') };
}

describe('processing job handler drain', () => {
  it('drains only the work its own request deferred', async () => {
    const { a, b } = twoRequests();
    const fileA = await uploadText(a.fileFn, ctx, 'note.txt', 'request a', 'note');
    const fileB = await uploadText(b.fileFn, ctx, 'note.txt', 'request b', 'note');
    expect(a.handler.drain).toBeTypeOf('function');

    a.gate.release();
    const drained = await a.handler.drain();

    expect(drained).toEqual({ status: 'settled', completed: expect.any(Number), failed: 0, pending: 0 });
    expect(drained.completed).toBeGreaterThan(0);
    // Drain itself already waited for processing and the metric write its processing deferred.
    expect(a.state.processed).toEqual(['request a']);
    expect(a.state.metrics).toContain('filefn.processing');
    expect(await a.fileFn.services.processing.listArtifactsForFile(fileA.fileId, ctx)).toHaveLength(1);
    await expect(Promise.all(a.deferred)).resolves.toBeDefined();

    // B's work was neither run to completion nor reported by A's drain.
    expect(b.state.processed).toEqual([]);
    expect(b.state.metrics).not.toContain('filefn.processing');
    expect(await b.fileFn.services.processing.listArtifactsForFile(fileB.fileId, ctx)).toHaveLength(0);
    expect(b.fileFn.services.processing).not.toBe(a.fileFn.services.processing);

    b.gate.release();
    const drainedB = await b.handler.drain();
    expect(drainedB.status).toBe('settled');
    expect(drainedB.completed).toBeGreaterThan(0);
    expect(b.state.processed).toEqual(['request b']);
    expect(await b.fileFn.services.processing.listArtifactsForFile(fileB.fileId, ctx)).toHaveLength(1);
  });

  it('reports an interrupted drain and the later settlement of the work it left running', async () => {
    const { a, b } = twoRequests();
    await uploadText(a.fileFn, ctx, 'note.txt', 'request a', 'note');
    await uploadText(b.fileFn, ctx, 'note.txt', 'request b', 'note');

    const controller = new AbortController();
    const interrupted = a.handler.drain({ signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    const first = await interrupted;
    expect(first.status).toBe('interrupted');
    expect(first.pending).toBeGreaterThan(0);
    expect(first.failed).toBe(0);
    expect(a.state.processed).toEqual([]);

    // An interrupted drain neither cancels A's work nor touches B's.
    a.gate.release();
    const second = await a.handler.drain();
    expect(second).toMatchObject({ status: 'settled', failed: 0, pending: 0 });
    expect(second.completed).toBeGreaterThan(0);
    expect(a.state.processed).toEqual(['request a']);
    expect(b.state.processed).toEqual([]);

    // Each settlement is reported once, and B's drain reports only B's work.
    expect(await a.handler.drain()).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
    b.gate.release();
    expect((await b.handler.drain()).completed).toBeGreaterThan(0);
    expect(b.state.processed).toEqual(['request b']);
  });

  it('returns at once for an already aborted signal without dropping the work', async () => {
    const { a } = twoRequests();
    await uploadText(a.fileFn, ctx, 'note.txt', 'request a', 'note');
    const aborted = AbortSignal.abort();

    const result = await a.handler.drain({ signal: aborted });

    expect(result.status).toBe('interrupted');
    expect(result.pending).toBeGreaterThan(0);
    a.gate.release();
    expect((await a.handler.drain()).status).toBe('settled');
    expect(a.state.processed).toEqual(['request a']);
  });

  it('counts a run whose processor failed as completed and leaves its outcome to the metric', async () => {
    const failing = requestScope({ database: memoryAdapter(), rootDir }, 'failing', 'processor down');
    await uploadText(failing.fileFn, ctx, 'note.txt', 'request a', 'note');
    failing.gate.release();

    const drained = await failing.handler.drain();

    expect(drained).toMatchObject({ status: 'settled', failed: 0, pending: 0 });
    expect(drained.completed).toBeGreaterThan(0);
    expect(failing.state.processingOk).toEqual([false]);
  });

  it('settles a drain with nothing deferred', async () => {
    const { a } = twoRequests();
    expect(await a.handler.drain()).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
  });
});

describe('drainDeferredWork', () => {
  /** A FileFn without a `processing` config whose event sink holds `upload.started` until `gate` opens. */
  function eventOnlyScope() {
    const gate = createGate();
    const delivered: string[] = [];
    const fileFn = createFileFn({
      database: memoryAdapter(),
      storage: createLocalStorageAdapter({ rootDir }),
      policies: [{ name: 'note', contentTypes: ['text/plain'], visibility: 'private' }],
      observability: {
        events: {
          async emit(event) {
            if (event.type !== 'upload.started') return;
            await gate.promise;
            delivered.push(event.type);
          },
        },
      },
    });
    return { fileFn, gate, delivered };
  }

  it('waits for a held upload event of its own instance when processing is not configured', async () => {
    const mine = eventOnlyScope();
    const theirs = eventOnlyScope();
    await uploadText(mine.fileFn, ctx, 'note.txt', 'request a', 'note');
    await uploadText(theirs.fileFn, ctx, 'note.txt', 'request b', 'note');
    expect(() => createProcessingJobHandler(mine.fileFn)).toThrow('FILEFN_PROCESSING_DISABLED');

    const options: DeferredDrainOptions = { signal: AbortSignal.timeout(20) };
    const interrupted: DeferredDrainResult = await drainDeferredWork(mine.fileFn, options);
    expect(interrupted).toMatchObject({ status: 'interrupted', failed: 0, pending: 1 });

    let returned = false;
    const waiting = drainDeferredWork(mine.fileFn).finally(() => {
      returned = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(returned).toBe(false);

    mine.gate.release();
    expect(await waiting).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(mine.delivered).toEqual(['upload.started']);
    expect(theirs.delivered).toEqual([]);

    theirs.gate.release();
    expect((await drainDeferredWork(theirs.fileFn)).status).toBe('settled');
    expect(theirs.delivered).toEqual(['upload.started']);
  });

  it('rejects an object createFileFn did not return', async () => {
    await expect(drainDeferredWork({} as FileFn)).rejects.toThrow('FILEFN_DEFERRED_DRAIN_UNBOUND');
  });

  it('leaves ProcessingJobHandler implementable with only handle and queue', async () => {
    // drain-root-types.test.ts type-checks that handle and queue are sufficient.
    const queueOnly: ProcessingJobHandler = {
      handle: async () => ({ status: 'dropped', reason: 'invalid-job' }),
      queue: async () => {},
    };
    await expect(queueOnly.queue({ messages: [] })).resolves.toBeUndefined();
  });
});

describe('createBackgroundScheduler drain', () => {
  it('counts failed work, waits for work handed in while draining, and never rejects', async () => {
    const scheduler = createBackgroundScheduler();
    const order: string[] = [];
    scheduler.schedule(async () => {
      order.push('first');
      // Deferred work handing in more deferred work, as processing does with its events.
      scheduler.schedule(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push('nested');
      });
    });
    scheduler.track(Promise.reject(new Error('sink down')));
    expect(scheduler.pending()).toBe(2);

    await expect(scheduler.drain()).resolves.toEqual({ status: 'settled', completed: 2, failed: 1, pending: 0 });
    expect(order).toEqual(['first', 'nested']);
    expect(scheduler.pending()).toBe(0);
  });

  it('keeps each scheduler\'s work to itself', async () => {
    const mine = createBackgroundScheduler();
    const theirs = createBackgroundScheduler();
    const gate = createGate();
    theirs.track(gate.promise);
    mine.track(Promise.resolve());

    expect(await mine.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(theirs.pending()).toBe(1);
    gate.release();
    expect(await theirs.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('never reports interrupted without an abort signal when work arrives around drain completion', async () => {
    const scheduler = createBackgroundScheduler();
    const later = createGate();

    // Empty scheduler snapshots settled synchronously even if work is tracked before the caller awaits it.
    const emptyDrain = scheduler.drain();
    scheduler.track(later.promise);
    expect(await emptyDrain).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
    expect(scheduler.pending()).toBe(1);

    // Work queued in a microtask right as the previous work finishes is still awaited by the same drain.
    const followUp = createGate();
    let drainedFollowUp = false;
    later.promise.then(() => {
      scheduler.track(followUp.promise);
    });
    const activeDrain = scheduler.drain().then((result) => {
      drainedFollowUp = true;
      return result;
    });

    later.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(drainedFollowUp).toBe(false);
    expect(scheduler.pending()).toBe(1);

    followUp.release();
    expect(await activeDrain).toEqual({ status: 'settled', completed: 2, failed: 0, pending: 0 });
  });

  it('accounts for each item in exactly one state across already-aborted drains', async () => {
    const scheduler = createBackgroundScheduler();

    scheduler.track(Promise.resolve());
    scheduler.track(Promise.reject(new Error('sink down')));
    // Same turn before promise reactions run: both are still pending, neither is counted settled yet.
    expect(await scheduler.drain({ signal: AbortSignal.abort() })).toEqual({
      status: 'interrupted', completed: 0, failed: 0, pending: 2,
    });

    // After the single settlement reaction runs, completed/failed and pending update together.
    await Promise.resolve();
    expect(await scheduler.drain({ signal: AbortSignal.abort() })).toEqual({
      status: 'settled', completed: 1, failed: 1, pending: 0,
    });
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
  });

  it('releases interrupted drain wait state and cleans up abort listeners', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);

    for (let i = 0; i < 25; i += 1) {
      const controller = new AbortController();
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
      const waiting = scheduler.drain({ signal: controller.signal });
      controller.abort();
      expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    }

    const finalController = new AbortController();
    const finalRemoveSpy = vi.spyOn(finalController.signal, 'removeEventListener');
    const finalDrain = scheduler.drain({ signal: finalController.signal });
    gate.release();
    expect(await finalDrain).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(finalRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('wakes on abort even when an earlier listener stops the abort event', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    const controller = new AbortController();
    controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());

    const waiting = scheduler.drain({ signal: controller.signal });
    controller.abort();
    expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });

    gate.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it.each(['after the abort', 'by an earlier abort listener'])('leaves work handed in %s on an idle scheduler to a later drain', async (when) => {
    const scheduler = createBackgroundScheduler();
    const first = createGate();
    const next = createGate();
    const controller = new AbortController();
    scheduler.track(first.promise);
    const handIn = () => scheduler.track(next.promise);
    if (when === 'by an earlier abort listener') controller.signal.addEventListener('abort', handIn);
    // Queued before the drain's wake resumes: abort while idle, then hand in more work.
    first.promise.then(() => {
      controller.abort();
      if (when === 'after the abort') handIn();
    });

    const waiting = scheduler.drain({ signal: controller.signal });
    first.release();
    expect(await waiting).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(scheduler.pending()).toBe(1);

    next.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('notices an abort whose event is never delivered', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    const signal = { aborted: false, addEventListener() {}, removeEventListener() {} };

    const waiting = scheduler.drain({ signal: signal as unknown as AbortSignal });
    signal.aborted = true;
    // The totals at the abort are reported, not those when the abort is noticed.
    scheduler.track(Promise.resolve());
    expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });

    gate.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 2, failed: 0, pending: 0 });
  });

  it('returns when the signal aborts while the drain is adding its listener', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    const controller = new AbortController();
    const { signal } = controller;
    const addEventListener = signal.addEventListener.bind(signal);
    vi.spyOn(signal, 'addEventListener').mockImplementation((...args: Parameters<typeof addEventListener>) => {
      addEventListener(...args);
      controller.abort();
    });

    expect(await scheduler.drain({ signal })).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });

    gate.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('leaves work handed in while the drain removes its listener to a later drain', async () => {
    const scheduler = createBackgroundScheduler();
    const first = createGate();
    const next = createGate();
    scheduler.track(first.promise);
    const { signal } = new AbortController();
    const removeEventListener = signal.removeEventListener.bind(signal);
    vi.spyOn(signal, 'removeEventListener').mockImplementation((...args: Parameters<typeof removeEventListener>) => {
      removeEventListener(...args);
      scheduler.track(next.promise);
    });

    const waiting = scheduler.drain({ signal });
    first.release();
    expect(await waiting).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(scheduler.pending()).toBe(1);

    next.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('ignores an abort event dispatched on a signal that has not aborted', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    const controller = new AbortController();
    let returned = false;
    const waiting = scheduler.drain({ signal: controller.signal }).finally(() => {
      returned = true;
    });

    controller.signal.dispatchEvent(new Event('abort'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);

    // The drain still observes the genuine abort that follows.
    controller.abort();
    expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });
    gate.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('reports each settlement to only one of several concurrent drains', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    scheduler.track(Promise.reject(new Error('sink down')));

    const drains = [scheduler.drain(), scheduler.drain()];
    gate.release();
    const results = await Promise.all(drains);
    expect(results.every((result) => result.status === 'settled' && result.pending === 0)).toBe(true);
    expect(results.reduce((sum, result) => sum + result.completed, 0)).toBe(1);
    expect(results.reduce((sum, result) => sum + result.failed, 0)).toBe(1);
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
  });
});

describe('ProcessingService.drainDeferred', () => {
  it('rejects when its background scheduler cannot drain', async () => {
    const service = createProcessingService({
      db: memoryAdapter(),
      storage: createLocalStorageAdapter({ rootDir }),
      events: { emit: () => false } as never,
      background: { schedule() {}, track() {} },
    });

    await expect(service.drainDeferred()).rejects.toThrow('FILEFN_DEFERRED_DRAIN_UNSUPPORTED');
  });
});
