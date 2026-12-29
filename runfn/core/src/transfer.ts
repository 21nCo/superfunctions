import { Buffer } from "node:buffer";
import { addAbortListener } from "node:events";
import { RunFnError } from "./errors.js";

/** Withhold bytes that could complete a registered value in the next chunk. */
export function guardTransferStream(
  source: ReadableStream<Uint8Array>,
  credential: Buffer,
  cleanup?: () => Promise<void>,
  signal?: AbortSignal,
  errorFor: (error: unknown) => RunFnError = () => new RunFnError("TRANSFER_FAILED"),
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let pending: Buffer = Buffer.alloc(0);
  let finished = false;
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  async function finish(cancel = false) {
    if (finished) return;
    finished = true;
    subscription?.[Symbol.dispose]();
    if (cancel) void reader.cancel().catch(() => {});
    reader.releaseLock();
    await cleanup?.();
  }
  return new ReadableStream({
    start(controller) {
      if (!signal) return;
      const abort = () => {
        if (finished) return;
        void finish(true).catch(() => {});
        controller.error(errorFor(new RunFnError("ABORTED")));
      };
      if (signal.aborted) abort();
      else subscription = addAbortListener(signal, abort);
    },
    async pull(controller) {
      try {
        while (true) {
          const chunk = await reader.read();
          if (finished) return;
          if (chunk.done) {
            if (pending.length) controller.enqueue(Uint8Array.from(pending));
            await finish();
            controller.close();
            return;
          }
          const bytes = Buffer.concat([pending, chunk.value]);
          if (bytes.includes(credential)) throw new RunFnError("TRANSFER_FAILED");
          const safeLength = bytes.length - credential.length + 1;
          if (safeLength <= 0) {
            pending = bytes;
            continue;
          }
          pending = bytes.subarray(safeLength);
          controller.enqueue(Uint8Array.from(bytes.subarray(0, safeLength)));
          return;
        }
      } catch (error) {
        await finish(true).catch(() => {});
        controller.error(errorFor(error));
      }
    },
    async cancel() {
      await finish(true);
    },
  }, { highWaterMark: 0 });
}
