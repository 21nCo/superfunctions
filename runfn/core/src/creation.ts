import { RunFnError } from "./errors.js";

/** Callers close over the original request so a replay uses the same idempotency key. */
export async function createWithReplay<T>(create: () => Promise<T>): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (!(error instanceof RunFnError) || error.code !== "RESULT_UNKNOWN") throw error;
    try {
      return await create();
    } catch (replayError) {
      // A rejected replay does not resolve whether the original call allocated a machine.
      const diagnostic = replayError instanceof RunFnError && replayError.code === "RESULT_UNKNOWN" &&
        replayError.retryAfterMs !== undefined ? replayError : error;
      throw new RunFnError("RESULT_UNKNOWN", {
        mayHaveRun: error.mayHaveRun || (replayError instanceof RunFnError && replayError.mayHaveRun),
        providerCode: diagnostic.providerCode,
        requestId: diagnostic.requestId,
        retryAfterMs: diagnostic.retryAfterMs,
      });
    }
  }
}
