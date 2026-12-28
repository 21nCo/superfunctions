import { expectTypeOf, it } from 'vitest';
import type {
  DeferredDrainOptions,
  DeferredDrainResult,
  drainDeferredWork,
  ProcessingJobHandler,
  ProcessingService,
} from '../src/index.js';

it('exports the deferred drain options and result from the server entry point', () => {
  expectTypeOf<DeferredDrainOptions>().toEqualTypeOf<NonNullable<Parameters<typeof drainDeferredWork>[1]>>();
  expectTypeOf<DeferredDrainResult>().toEqualTypeOf<Awaited<ReturnType<typeof drainDeferredWork>>>();
});

it('keeps drain methods optional for host implementations', () => {
  const handler: ProcessingJobHandler = {
    handle: async () => ({ status: 'dropped', reason: 'invalid-job' }),
    queue: async () => {},
  };
  expectTypeOf(handler).toExtend<ProcessingJobHandler>();
  expectTypeOf<Omit<ProcessingService, 'drainDeferred'>>().toExtend<ProcessingService>();
});
