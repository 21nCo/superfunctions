/**
 * Tells a flush that attachFlushHooks starts at beforeunload from any other. The
 * page can still be visible then, and only another flush may start ordinary
 * requests of a sinkHttp memory queue. A hidden page needs no such mark.
 */

// Registered, as the hook, the logger and the sink can come from different
// copies of this module (`@logfn/core` and `@logfn/core/browser`).
const PAGE_FLUSH = Symbol.for("@logfn/core:page-flush");
const scope = globalThis as { [PAGE_FLUSH]?: boolean };

/** Whether the running synchronous call belongs to a beforeunload flush of attachFlushHooks */
export function isPageFlush(): boolean {
  return scope[PAGE_FLUSH] === true;
}

/** Runs `start` with isPageFlush() returning `value` during its synchronous part */
export function withPageFlush<T>(value: boolean, start: () => T): T {
  const previous = scope[PAGE_FLUSH];
  scope[PAGE_FLUSH] = value;
  try {
    return start();
  } finally {
    scope[PAGE_FLUSH] = previous;
  }
}
