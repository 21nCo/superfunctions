import type { createProcessingContainerDispatcher, ProcessingDispatchResult } from './dispatch.js';

/** Delay for a message whose dispatch threw, so a broken host does not use up its attempts within seconds. */
const DISPATCH_ERROR_RETRY_DELAY_SECONDS = 30;

/** The part of a Workers queue `Message` the consumer uses. */
export interface ProcessingQueueMessage {
  readonly body: unknown;
  /** 1-based delivery attempt. */
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** The part of a Workers queue `MessageBatch` the consumer uses. */
export interface ProcessingQueueBatch {
  readonly messages: readonly ProcessingQueueMessage[];
}

/**
 * What `createProcessingContainerDispatcher` returns. A host may pass its own
 * `dispatch` that wraps the dispatcher's, for example to record each result.
 */
export type ProcessingQueueDispatcher = Pick<ReturnType<typeof createProcessingContainerDispatcher>, 'dispatch'>;

export interface ProcessingQueueConsumer {
  /**
   * Dispatches each message in turn and settles it exactly once before the next
   * one starts: acknowledged on success or a terminal result, redelivered on a
   * retryable result or an error.
   *
   * Rejects with an `AggregateError`, after the whole batch, only when the
   * queue refused a settlement. Let it propagate from the Worker's handler:
   * Cloudflare then redelivers the unsettled messages and keeps the settlements
   * already made, while a normal return would acknowledge them all.
   */
  queue(batch: ProcessingQueueBatch): Promise<void>;
}

/**
 * Creates the Cloudflare Queues consumer that sends `filefn.processing` jobs to
 * the processing container. A redelivered message goes out with its original
 * body and its new attempt number, and the dispatcher authorizes it again. The
 * container recognizes finished work only under the same run key, so
 * `authorizeJob` must approve the same key on every delivery of a job. With
 * `trustProducer`, each message must carry its own valid `idempotencyKey`:
 * without one, the container derives a key from its configured processors, and
 * a delivery after they change runs finished work again.
 *
 * Messages run one at a time, each for up to the dispatcher's `timeoutMs`. Keep
 * the queue's `max_batch_size` small enough for a batch to finish within the
 * Worker's time limit, and use `max_concurrency` for parallel jobs.
 */
export function createProcessingQueueConsumer(dispatcher: ProcessingQueueDispatcher): ProcessingQueueConsumer {
  if (typeof dispatcher?.dispatch !== 'function') {
    throw new TypeError('FILEFN_QUEUE_CONSUMER_CONFIG_INVALID: a dispatcher with dispatch() is required');
  }

  return {
    async queue(batch) {
      const settlementErrors: unknown[] = [];
      for (const message of batch.messages) {
        let result: ProcessingDispatchResult | undefined;
        try {
          result = await dispatcher.dispatch(message.body, { attempts: message.attempts });
        } catch {
          // The dispatcher does not throw, but a host's wrapper may. The queue's retry limit bounds it.
        }
        // Outside the try above: a settlement that throws must not be followed by a second one.
        try {
          if (result?.status === 'success' || result?.status === 'terminal') {
            message.ack();
          } else {
            message.retry({ delaySeconds: result?.retryAfterSeconds ?? DISPATCH_ERROR_RETRY_DELAY_SECONDS });
          }
        } catch (error) {
          settlementErrors.push(error);
        }
      }
      if (settlementErrors.length > 0) {
        throw new AggregateError(settlementErrors, `FILEFN_QUEUE_SETTLEMENT_FAILED: ${settlementErrors.length} message(s) could not be settled`);
      }
    },
  };
}
