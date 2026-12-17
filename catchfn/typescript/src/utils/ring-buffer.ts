/**
 * A fixed-capacity buffer that keeps the newest entries, plus the time-window
 * query the collectors expose as `collect({ since, until })`.
 */

/** Inclusive time window in milliseconds since the Unix epoch. */
export interface CollectWindow {
  /** Keep entries with `timestamp >= since`. */
  since?: number;
  /** Keep entries with `timestamp <= until`. */
  until?: number;
}

export interface EvictionStats {
  /** Number of in-window FIFO overwrites established by this collector. */
  count: number;
  /** False when count is only a lower bound. */
  exact: boolean;
}

export interface CollectResult<T> {
  events: T[];
  evictions: EvictionStats;
}

export function assertCapacity(capacity: number, name = "maxSize"): void {
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw new RangeError(`${name} must be a nonnegative integer`);
}

function bound(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || Number.isNaN(value)) throw new RangeError(`${name} must be a number of milliseconds`);
  return value;
}

function readWindow(window: CollectWindow): CollectWindow {
  return { since: bound(window.since, "since"), until: bound(window.until, "until") };
}

function inWindow(timestamp: number, { since, until }: CollectWindow): boolean {
  return (since === undefined || timestamp >= since) && (until === undefined || timestamp <= until);
}

const RECENT_EVICTIONS = 512;
const MAX_COUNT = Number.MAX_SAFE_INTEGER;

class EvictionHistory {
  // The ring uses only indices 0–511. Its own numeric slots need neither a
  // global constructor nor inherited setters from the page.
  private readonly recent = { __proto__: null } as Partial<Record<number, number>>;
  private next = 0;
  private size = 0;
  private olderCount = 0;
  private olderMin = Infinity;
  private olderMax = -Infinity;
  // NaN matches an unbounded query only and cannot contribute to a time range.
  private olderNaNCount = 0;

  record(timestamp: number): void {
    const oldest = this.recent[this.next];
    this.recent[this.next] = timestamp;
    if (this.size < RECENT_EVICTIONS) {
      this.size += 1;
    } else if (oldest !== undefined) {
      if (oldest !== oldest) {
        if (this.olderNaNCount < MAX_COUNT) this.olderNaNCount += 1;
      } else {
        if (this.olderCount < MAX_COUNT) this.olderCount += 1;
        if (oldest < this.olderMin) this.olderMin = oldest;
        if (oldest > this.olderMax) this.olderMax = oldest;
      }
    }
    this.next = (this.next + 1) % RECENT_EVICTIONS;
  }

  query(window: CollectWindow): EvictionStats {
    const { since, until } = window;

    let count = 0;
    for (let index = 0; index < this.size; index += 1) {
      const timestamp = this.recent[index];
      if (timestamp !== undefined && inWindow(timestamp, window)) count += 1;
    }

    const overlapsOlder = this.olderCount > 0 &&
      (since === undefined || since <= this.olderMax) && (until === undefined || until >= this.olderMin);
    if (overlapsOlder && !(inWindow(this.olderMin, window) && inWindow(this.olderMax, window))) {
      return { count, exact: false };
    }

    const olderMatches = overlapsOlder ? this.olderCount : 0;
    const unorderedMatches = since === undefined && until === undefined ? this.olderNaNCount : 0;
    const remaining = MAX_COUNT - count;
    if (olderMatches > remaining || unorderedMatches > remaining - olderMatches) {
      return { count: MAX_COUNT, exact: false };
    }
    return {
      count: count + olderMatches + unorderedMatches,
      exact: olderMatches < MAX_COUNT && unorderedMatches < MAX_COUNT,
    };
  }
}

export class RingBuffer<T extends { timestamp: number }> {
  private readonly slots: Array<T | undefined>;
  private readonly trackEvictions: boolean;
  private evictionHistory?: EvictionHistory;
  private evictionHistoryIncomplete = false;
  private evictionTimestampRead?: "reading" | "interrupted";
  private start = 0;
  private count = 0;

  constructor(readonly capacity: number, options?: { trackEvictions?: boolean }) {
    assertCapacity(capacity, "capacity");
    this.slots = new Array<T | undefined>(capacity);
    this.trackEvictions = options?.trackEvictions === true;
  }

  /** Append an entry, evicting the oldest one when the buffer is full. */
  push(entry: T): void {
    if (this.capacity === 0) return;
    let timestamp: number | undefined;
    if (this.trackEvictions && this.count === this.capacity) {
      try {
        timestamp = this.readEvictionTimestamp();
      } catch {
        // An unreadable timestamp leaves a lower bound and must not stop capture.
      }
    }
    // A timestamp getter may have cleared or pushed to this buffer.
    if (this.count < this.capacity) {
      this.slots[(this.start + this.count) % this.capacity] = entry;
      this.count += 1;
      return;
    }
    if (this.trackEvictions) {
      try {
        if (timestamp === undefined) this.evictionHistoryIncomplete = true;
        else (this.evictionHistory ??= new EvictionHistory()).record(timestamp);
      } catch {
        this.evictionHistoryIncomplete = true;
      }
    }
    this.slots[this.start] = entry;
    this.start = (this.start + 1) % this.capacity;
  }

  private readEvictionTimestamp(): number | undefined {
    if (this.evictionTimestampRead) {
      this.evictionTimestampRead = "interrupted";
      return undefined;
    }
    try {
      // A getter can replace the oldest entry. Retry once if there is still an
      // eviction to record, then leave a lower bound if that read is interrupted too.
      for (let attempt = 0; attempt < 2 && this.count === this.capacity; attempt += 1) {
        this.evictionTimestampRead = "reading";
        let timestamp: unknown;
        try {
          timestamp = this.slots[this.start]?.timestamp;
        } catch {
          // The getter may have changed the buffer before it threw.
        }
        if (this.evictionTimestampRead === "reading") {
          return typeof timestamp === "number" ? timestamp : undefined;
        }
      }
      return undefined;
    } finally {
      this.evictionTimestampRead = undefined;
    }
  }

  /** Entries in insertion order, oldest first. */
  toArray(): T[] {
    const result: T[] = [];
    for (let index = 0; index < this.count; index += 1) result.push(this.slots[(this.start + index) % this.capacity] as T);
    return result;
  }

  /**
   * Entries whose timestamp lies in the inclusive window, in insertion order.
   * Either bound may be omitted; an empty window (`since > until`) matches
   * nothing. Entries are filtered rather than searched, so a wall clock that
   * stepped backwards cannot hide an entry.
   */
  query(window: CollectWindow = {}): T[] {
    return this.queryEvents(readWindow(window));
  }

  /** Query retained events and FIFO loss. Without tracking, a full buffer may have lost entries. */
  queryWithStats(window: CollectWindow = {}): CollectResult<T> {
    const bounds = readWindow(window);
    const { since, until } = bounds;
    const emptyWindow = since !== undefined && until !== undefined && since > until;
    const mayHaveUntrackedEvictions = !this.trackEvictions && this.capacity > 0 && this.count === this.capacity;
    const evictions = emptyWindow
      ? { count: 0, exact: true }
      : this.evictionHistory?.query(bounds) ?? { count: 0, exact: !mayHaveUntrackedEvictions };
    if (!emptyWindow && this.evictionHistoryIncomplete) evictions.exact = false;
    return { events: this.queryEvents(bounds), evictions };
  }

  private queryEvents({ since, until }: CollectWindow): T[] {
    return this.toArray().filter(
      (entry) => (since === undefined || entry.timestamp >= since) && (until === undefined || entry.timestamp <= until)
    );
  }

  clear(): void {
    this.slots.fill(undefined);
    this.start = 0;
    this.count = 0;
    this.evictionHistory = undefined;
    this.evictionHistoryIncomplete = false;
    if (this.evictionTimestampRead) this.evictionTimestampRead = "interrupted";
  }

  get size(): number {
    return this.count;
  }
}
