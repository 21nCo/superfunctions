import { CONSOLE_EVIDENCE_SCHEMA_VERSION, CONSOLE_LEVELS, freezeEvent, takeSeq, type ConsoleEvidenceEvent, type ConsoleLevel } from "../events.js";
import { nonnegativeInteger, now } from "../utils/platform.js";
import { RingBuffer, assertCapacity, type CollectResult, type CollectWindow } from "../utils/ring-buffer.js";

type ConsoleFunction = (...args: unknown[]) => void;
type Listener = (level: ConsoleLevel, argumentCount: number) => void;

// All console collectors share one set of wrappers. The first start() installs
// them and the last stop() removes them; collectors that overlap in any order
// each see only what was logged while they ran.
let listeners = new Set<Listener>();
let restore: (() => void) | undefined;

function subscribe(listener: Listener): () => void {
  if (listeners.size === 0) {
    listeners = new Set();
    const current = listeners;
    const originals = new Map<ConsoleLevel, ConsoleFunction>();
    const wrappers = new Map<ConsoleLevel, ConsoleFunction>();
    const cleanup = () => {
      // Put back only the functions we replaced and still own. If another
      // library wrapped ours after start(), ours stays in its chain, inert
      // because `current` is now empty.
      for (const [level, original] of originals) {
        if (console[level] === wrappers.get(level)) console[level] = original;
      }
    };
    try {
      let capturing = false;
      for (const level of CONSOLE_LEVELS) {
        const original = console[level] as ConsoleFunction;
        if (typeof original !== "function") continue;
        const wrapper: ConsoleFunction = function (this: unknown, ...args: unknown[]) {
          const result = original.apply(this ?? console, args);
          if (!capturing && current.size > 0) {
            capturing = true;
            try {
              for (const receive of current) {
                try {
                  receive(level, args.length);
                } catch {
                  /* Capture must never break the application's logging. */
                }
              }
            } finally {
              capturing = false;
            }
          }
          return result;
        };
        originals.set(level, original);
        wrappers.set(level, wrapper);
        console[level] = wrapper;
      }
    } catch (error) {
      cleanup();
      throw error;
    }
    restore = cleanup;
  }
  const current = listeners;
  current.add(listener);
  return () => {
    current.delete(listener);
    if (current === listeners && current.size === 0) {
      restore?.();
      restore = undefined;
    }
  };
}

/**
 * Records `console.log/info/warn/error/debug` calls as console evidence
 * events in a bounded buffer. Runs on its own, without a reporter or server.
 */
export class ConsoleCollector {
  private readonly events: RingBuffer<ConsoleEvidenceEvent>;
  private unsubscribe?: () => void;

  constructor(maxSize = 100) {
    assertCapacity(maxSize);
    this.events = new RingBuffer(maxSize, { trackEvictions: true });
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = subscribe((level, argumentCount) => this.#record(level, argumentCount));
  }

  /** Record metadata already obtained by caller instrumentation. */
  record(level: ConsoleLevel, argumentCount: number, lineno?: number, colno?: number): void {
    const count = nonnegativeInteger(argumentCount);
    if (count === undefined || !CONSOLE_LEVELS.includes(level)) return;
    this.#record(level, count, nonnegativeInteger(lineno), nonnegativeInteger(colno));
  }

  #record(level: ConsoleLevel, argumentCount: number, lineno?: number, colno?: number): void {
    if (this.events.capacity === 0) return;
    const timestamp = now();
    if (timestamp === undefined) return;
    this.events.push(freezeEvent({
      schemaVersion: CONSOLE_EVIDENCE_SCHEMA_VERSION,
      kind: "console",
      seq: takeSeq(),
      timestamp,
      level,
      argumentCount,
      source: "console",
      ...(lineno !== undefined && colno !== undefined ? { lineno, colno } : {}),
    }));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Captured events, oldest first, optionally limited to a time window. */
  collect(window?: CollectWindow): ConsoleEvidenceEvent[] {
    return this.events.query(window);
  }

  collectWithStats(window?: CollectWindow): CollectResult<ConsoleEvidenceEvent> {
    return this.events.queryWithStats(window);
  }

  clear(): void {
    this.events.clear();
  }

  size(): number {
    return this.events.size;
  }
}
