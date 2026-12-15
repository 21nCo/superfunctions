import type { FileFn } from '../../src/index.js';

/**
 * Resolves when the next processing run completes or fails, and removes both
 * listeners then, so repeated calls on one instance do not pile them up.
 */
export function nextProcessingSettled(events: FileFn['events']): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = () => {
      events.off('processing.completed', done);
      events.off('processing.failed', done);
      resolve();
    };
    events.on('processing.completed', done);
    events.on('processing.failed', done);
  });
}
