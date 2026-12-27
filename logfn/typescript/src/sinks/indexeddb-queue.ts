/**
 * Durable event queue of the HTTP sink, stored in the browser's IndexedDB
 */

import type { LogEvent } from "../types.js";

/**
 * A stored event. `id` grows with every write, but starts again when the
 * database is deleted and created anew; `write` is random for each write, so
 * both together name one stored event for good.
 */
export interface StoredEvent {
  id: number;
  write: string;
  queue: string;
  event: LogEvent;
  /** Logged by a callback of the sink; a loss of it is not reported to that callback */
  diagnostic?: true;
}

const DATABASE = "logfn-http-queue";
const STORE = "events";
const INDEX = "queue";

// An open that waits behind another tab's deletion of the database gets no
// event, so it is given up after this time.
const OPEN_TIMEOUT_MS = 10_000;

/**
 * The events stored under one queue name, oldest first. Every tab and sink
 * that uses the same name shares them. Each method is one transaction and
 * settles once it has committed or rolled back.
 */
export class IndexedDbQueue {
  private opening: Promise<IDBDatabase> | null = null;
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly limit: number
  ) {}

  // One request at a time: `opening` is kept until the request settles, also
  // when the callers were given up on, so retries do not pile up requests.
  private async open(): Promise<IDBDatabase> {
    if (this.closed) throw new Error("LogFn IndexedDB queue is closed");
    if (this.opening) return this.opening;
    const request = indexedDB.open(DATABASE, 1);
    let opening = new Promise<IDBDatabase>((resolve, reject) => {
      const forget = () => {
        if (this.opening === opening) this.opening = null;
      };
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true }).createIndex(INDEX, "queue");
      };
      let givenUp = false;
      const giveUp = () => {
        givenUp = true;
        reject(new Error("LogFn IndexedDB queue is blocked by another tab"));
      };
      const timer = setTimeout(giveUp, OPEN_TIMEOUT_MS);
      request.onblocked = giveUp;
      request.onerror = () => {
        clearTimeout(timer);
        forget();
        reject(request.error ?? new Error("LogFn IndexedDB queue could not be opened"));
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        const database = request.result;
        if (givenUp && this.closed) {
          database.close();
          return;
        }
        // Lets another tab upgrade or delete the database; the next call reopens it.
        database.onversionchange = () => {
          database.close();
          forget();
        };
        database.onclose = forget;
        if (givenUp) {
          opening = Promise.resolve(database);
          this.opening = opening;
        } else {
          resolve(database);
        }
      };
    });
    this.opening = opening;
    return opening;
  }

  private async run<T>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore, decide: (value: T) => void) => void
  ): Promise<T> {
    const database = await this.open();
    return new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      let decided: T;
      transaction.oncomplete = () => resolve(decided);
      transaction.onabort = () => reject(transaction.error ?? new Error("LogFn IndexedDB transaction aborted"));
      try {
        body(transaction.objectStore(STORE), (value) => {
          decided = value;
        });
      } catch (error) {
        reject(error);
        transaction.abort();
      }
    });
  }

  /**
   * Stores all events or none, then removes the oldest beyond the limit.
   * `evictedDiagnostics` are the diagnostic ones among the `evicted`; `ids` are
   * those of the events, in order.
   */
  add(
    events: LogEvent[],
    diagnostics?: WeakSet<LogEvent>
  ): Promise<{ evicted: number; evictedDiagnostics: number; size: number; ids: number[] }> {
    return this.run("readwrite", (store, decide) => {
      const write = crypto.getRandomValues(new Uint32Array(4)).join("-");
      const ids: number[] = [];
      for (const event of events) {
        const added = store.add({ queue: this.name, write, event, ...(diagnostics?.has(event) ? { diagnostic: true } : {}) });
        added.onsuccess = () => ids.push(Number(added.result));
      }
      const index = store.index(INDEX);
      const count = index.count(this.name);
      count.onsuccess = () => {
        const evicted = Math.max(0, count.result - this.limit);
        const size = count.result - evicted;
        if (evicted === 0) {
          decide({ evicted, evictedDiagnostics: 0, size, ids });
          return;
        }
        // Read and delete one row at a time so a large eviction stays bounded.
        const oldest = index.openCursor(this.name);
        let removed = 0;
        let evictedDiagnostics = 0;
        oldest.onsuccess = () => {
          const cursor = oldest.result!;
          if ((cursor.value as StoredEvent).diagnostic) evictedDiagnostics += 1;
          cursor.delete();
          removed += 1;
          if (removed < evicted) cursor.continue();
          else decide({ evicted, evictedDiagnostics, size, ids });
        };
      };
    });
  }

  /** The number of stored events and the id of the newest (0 when empty) */
  tail(): Promise<{ size: number; lastId: number }> {
    return this.run("readonly", (store, decide) => {
      const index = store.index(INDEX);
      const count = index.count(this.name);
      const newest = index.openKeyCursor(this.name, "prev");
      newest.onsuccess = () => decide({ size: count.result, lastId: Number(newest.result?.primaryKey ?? 0) });
    });
  }

  /** The oldest stored events with an id above `after` and up to `upTo` that `only` accepts, at most `limit` */
  batch(limit: number, after = 0, upTo = Infinity, only: (id: number) => boolean = () => true): Promise<StoredEvent[]> {
    return this.run("readonly", (store, decide) => {
      const rows: StoredEvent[] = [];
      decide(rows);
      const request = store.index(INDEX).openCursor(this.name);
      request.onsuccess = () => {
        const cursor = request.result;
        const id = Number(cursor?.primaryKey);
        if (!cursor || id > upTo) return;
        if (id <= after) {
          cursor.continuePrimaryKey(this.name, after + 1);
          return;
        }
        if (only(id)) rows.push(cursor.value as StoredEvent);
        if (rows.length < limit) cursor.continue();
      };
    });
  }

  /** Removes exactly these events; returns how many stay stored */
  acknowledge(events: StoredEvent[]): Promise<number> {
    return this.run("readwrite", (store, decide) => {
      let left = 0;
      const count = store.index(INDEX).count(this.name);
      count.onsuccess = () => decide((left = count.result));
      for (const { id, write } of events) {
        const current = store.get(id);
        current.onsuccess = () => {
          // Another event can have this id in a database created anew.
          if ((current.result as StoredEvent | undefined)?.write !== write) return;
          store.delete(id);
          decide(--left);
        };
      }
    });
  }

  /** Closes the connection for good; stored events stay */
  async close(): Promise<void> {
    this.closed = true;
    (await this.opening?.catch(() => undefined))?.close();
  }
}
