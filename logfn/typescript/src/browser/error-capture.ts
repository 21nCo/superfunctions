/**
 * Browser error capture utilities
 */

import type { Logger } from "../core/logger.js";
import { isErrorValue } from "../pipeline/redact.js";

// Both package entry points can carry their own copy of this module. Share
// the page's pending beforeunload hooks across them, through async wrappers.
const BEFORE_UNLOAD_FLUSHES = Symbol.for("@logfn/core:before-unload-flushes");
type UnloadFlushes = { count: number; done: Promise<void>; finish: () => void };
type FlushPage = Window & { [BEFORE_UNLOAD_FLUSHES]?: UnloadFlushes };

export function beforeUnloadFlushDone(page: FlushPage): Promise<void> | undefined {
  return page[BEFORE_UNLOAD_FLUSHES]?.done;
}

/**
 * Capture browser window errors and unhandled promise rejections
 */
export function captureBrowserErrors(logger: Logger): () => void {
  if (typeof window === "undefined") {
    throw new Error(
      "captureBrowserErrors can only be used in browser environments"
    );
  }

  const errorHandler = (event: ErrorEvent) => {
    logger.error(
      "Uncaught error",
      {
        message: event.message,
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
        error: isErrorValue(event.error) ? event.error : undefined,
      },
      ["browser-error", "uncaught"]
    );
  };

  const rejectionHandler = (event: PromiseRejectionEvent) => {
    logger.error(
      "Unhandled promise rejection",
      {
        reason: event.reason,
      },
      ["browser-error", "unhandled-rejection"]
    );
  };

  window.addEventListener("error", errorHandler);
  window.addEventListener("unhandledrejection", rejectionHandler);

  // Return cleanup function
  return () => {
    window.removeEventListener("error", errorHandler);
    window.removeEventListener("unhandledrejection", rejectionHandler);
  };
}

/**
 * Attach flush hooks for browser unload events. Such a flush starts no ordinary
 * request of a sinkHttp memory queue: what does not fit in keepalive requests
 * stays queued, and is delivered as usual once the page is visible or stays open.
 */
export function attachFlushHooks(logger: Logger): () => void {
  if (typeof window === "undefined") {
    throw new Error(
      "attachFlushHooks can only be used in browser environments"
    );
  }

  const visibilityHandler = () => {
    if (document.visibilityState === "hidden") {
      logger.flush().catch(() => {
        console.error("[logfn] Failed to flush on visibility change");
      });
    }
  };

  const page: FlushPage = window;
  const unloadHandler = async () => {
    let pending = page[BEFORE_UNLOAD_FLUSHES];
    if (!pending) {
      let finish!: () => void;
      const done = new Promise<void>((resolve) => { finish = resolve; });
      pending = page[BEFORE_UNLOAD_FLUSHES] = { count: 0, done, finish };
    }
    pending.count += 1;
    try {
      await logger.flush();
    } catch {
      // Best effort
    } finally {
      pending.count -= 1;
      if (pending.count === 0) {
        delete page[BEFORE_UNLOAD_FLUSHES];
        pending.finish();
      }
    }
  };

  window.addEventListener("visibilitychange", visibilityHandler);
  window.addEventListener("beforeunload", unloadHandler);

  return () => {
    window.removeEventListener("visibilitychange", visibilityHandler);
    window.removeEventListener("beforeunload", unloadHandler);
  };
}
