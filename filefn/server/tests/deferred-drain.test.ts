import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn, createProcessingJobHandler, createProcessingService, type Processor } from '../src/index.js';
import { createBackgroundScheduler } from '../src/runtime.js';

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
function requestScope(shared: { database: ReturnType<typeof memoryAdapter>; rootDir: string }, name: string) {
  const gate = createGate();
  const deferred: Promise<unknown>[] = [];
  const state = { processed: [] as string[], metrics: [] as string[] };
  const processor: Processor = {
    name: `gated-${name}`,
    supportedMimeTypes: ['text/plain'],
    async process(input, getData) {
      await gate.promise;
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

async function uploadNote(fileFn: ReturnType<typeof createFileFn>, text: string) {
  const body = Buffer.from(text);
  const session = await fileFn.createUploadSession({
    policy: 'note', fileName: 'note.txt', size: body.length, mimeType: 'text/plain',
  }, ctx);
  const part = await fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body, body.length, ctx);
  await fileFn.completeUploadPart({
    uploadSessionId: session.uploadSessionId, partNumber: 1, etag: part.etag, size: part.size,
  }, ctx);
  return fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, ctx);
}

function twoRequests() {
  const shared = { database: memoryAdapter(), rootDir };
  return { a: requestScope(shared, 'a'), b: requestScope(shared, 'b') };
}

describe('processing job handler drain', () => {
  it('drains only the work its own request deferred', async () => {
    const { a, b } = twoRequests();
    const fileA = await uploadNote(a.fileFn, 'request a');
    const fileB = await uploadNote(b.fileFn, 'request b');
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
    await uploadNote(a.fileFn, 'request a');
    await uploadNote(b.fileFn, 'request b');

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
    await uploadNote(a.fileFn, 'request a');
    const aborted = AbortSignal.abort();

    const result = await a.handler.drain({ signal: aborted });

    expect(result.status).toBe('interrupted');
    expect(result.pending).toBeGreaterThan(0);
    a.gate.release();
    expect((await a.handler.drain()).status).toBe('settled');
    expect(a.state.processed).toEqual(['request a']);
  });

  it('settles a drain with nothing deferred', async () => {
    const { a } = twoRequests();
    expect(await a.handler.drain()).toEqual({ status: 'settled', completed: 0, failed: 0, pending: 0 });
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
    const protoRemoveSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener');

    try {
      for (let i = 0; i < 25; i += 1) {
        const controller = new AbortController();
        const waiting = scheduler.drain({ signal: controller.signal });
        controller.abort();
        expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });
        expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      }

      const finalController = new AbortController();
      const finalDrain = scheduler.drain({ signal: finalController.signal });
      gate.release();
      expect(await finalDrain).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
      expect(getEventListeners(finalController.signal, 'abort')).toHaveLength(0);
      expect(protoRemoveSpy).toHaveBeenCalledTimes(26);
    } finally {
      protoRemoveSpy.mockRestore();
    }

    // Fallback path for a custom duck-typed signal that AbortSignal.any rejects.
    const customGate = createGate();
    scheduler.track(customGate.promise);
    const customSignal = {
      aborted: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as AbortSignal;
    const customDrain = scheduler.drain({ signal: customSignal });
    customGate.release();
    expect(await customDrain).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(customSignal.removeEventListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('wakes an interrupted drain even when an earlier abort listener stops propagation', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    const controller = new AbortController();
    let suppressedSecondListener = false;

    controller.signal.addEventListener('abort', (event) => {
      event.stopImmediatePropagation();
    });
    controller.signal.addEventListener('abort', () => {
      suppressedSecondListener = true;
    });

    scheduler.track(gate.promise);
    const waiting = scheduler.drain({ signal: controller.signal });
    controller.abort();

    expect(await waiting).toEqual({ status: 'interrupted', completed: 0, failed: 0, pending: 1 });
    expect(suppressedSecondListener).toBe(false);
    expect(scheduler.pending()).toBe(1);

    gate.release();
    expect(await scheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('captures a consistent snapshot at the idle and abort boundary', async () => {
    // Abort while empty before later work is queued: current drain is settled, later work stays pending.
    const settledScheduler = createBackgroundScheduler();
    const first = createGate();
    const second = createGate();
    const controller = new AbortController();
    settledScheduler.track(first.promise);
    first.promise.then(() => {
      controller.abort();
      settledScheduler.track(second.promise);
    });
    const settledDrain = settledScheduler.drain({ signal: controller.signal });
    first.release();

    expect(await settledDrain).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
    expect(settledScheduler.pending()).toBe(1);
    second.release();
    expect(await settledScheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });

    // Queue later work before aborting: current drain observes that work as pending on interruption.
    const interruptedScheduler = createBackgroundScheduler();
    const third = createGate();
    const fourth = createGate();
    const secondController = new AbortController();
    interruptedScheduler.track(third.promise);
    third.promise.then(() => {
      interruptedScheduler.track(fourth.promise);
      secondController.abort();
    });
    const interruptedDrain = interruptedScheduler.drain({ signal: secondController.signal });
    third.release();

    expect(await interruptedDrain).toEqual({ status: 'interrupted', completed: 1, failed: 0, pending: 1 });
    fourth.release();
    expect(await interruptedScheduler.drain()).toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
  });

  it('never rejects when a custom AbortSignal throws from addEventListener', async () => {
    const scheduler = createBackgroundScheduler();
    const gate = createGate();
    scheduler.track(gate.promise);
    const brokenSignal = {
      aborted: false,
      addEventListener() {
        throw new Error('listener registration failed');
      },
      removeEventListener() {},
    } as unknown as AbortSignal;

    const waiting = scheduler.drain({ signal: brokenSignal });
    gate.release();
    await expect(waiting).resolves.toEqual({ status: 'settled', completed: 1, failed: 0, pending: 0 });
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
