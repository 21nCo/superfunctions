import { err } from '@superfunctions/envelope';
import type { BillFnClientErrorEnvelope } from './types.js';

/** The state container behind the framework-neutral models. The package does not export this file. */
export function createModelState<T extends object>(initial: T) {
  const listeners = new Set<(state: T) => void>();
  let state = initial;
  return {
    getState: () => state,
    subscribe(listener: (state: T) => void): () => void {
      // A wrapper per subscription, so one listener subscribed twice unsubscribes independently.
      const entry = (next: T) => listener(next);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    update(change: Partial<T>): void {
      state = { ...state, ...change };
      for (const listener of [...listeners]) listener(state);
    }
  };
}

/** For a success reply that lacks its data. */
export function invalidResponse(resource: string): BillFnClientErrorEnvelope {
  return err({
    code: 'BILLFN_INVALID_RESPONSE',
    message: `BillFn returned an unusable ${resource} response`,
    status: 500,
    retryable: false
  });
}
