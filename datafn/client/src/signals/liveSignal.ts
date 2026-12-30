/**
 * LiveSignal — lifecycle-aware signal wrapper that survives switchContext().
 *
 * A LiveSignal holds a factory closure that creates raw signals.
 * When rebind() is called (by LiveSignalRegistry after a context switch),
 * the factory is re-invoked to produce a new raw signal bound to the new
 * realClient, and existing subscribers continue receiving updates.
 */

import type { DatafnSignal, DatafnError } from "@datafn/core";
import { dfqlKey } from "@datafn/core";
import { cancelIdleWait, isValueDropped, timezoneKeyOf, type BatchSignal } from "./derived.js";
import type { DatafnSignalCacheOptions, DatafnSignalOptions } from "./options.js";

type SignalFactory<T> = () => DatafnSignal<T>;
type UnsubscribeFn = () => void;
type LiveSignalChangeHandler<T> = (signal: LiveSignal<T>) => void;

/** Stands for the timezones of a value that were never known: no key equals it. */
const UNKNOWN_TIMEZONES = "unknown";

const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_IDLE_SIGNALS = 200;

export class LiveSignal<T> implements DatafnSignal<T> {
  private raw: DatafnSignal<T> | null = null;
  private rawUnsub: UnsubscribeFn | null = null;
  private disposed = false;
  private lastValue: T | undefined = undefined;
  private currentError: DatafnError | null = null;
  private subscribers = new Set<(value: T) => void>();
  private lastAccessedAt = Date.now();
  // Set when the last reader unsubscribes; cleared when one subscribes.
  private readersLeft = false;
  // Set by a rebind until the new raw signal settles. What that signal gives
  // before then (a default, a count of zero) is not a result yet.
  private settling = false;
  // Set by dropValue() until rebind() has told the readers.
  private tellReaders = false;
  private dropped = false;
  private disposedAt = 0;
  private drops = 0;
  // The timezones of the last value, while it is one of an earlier raw signal.
  private carriedTimezones: string | undefined;
  // Whether the readers were told that the last value is not available for now.
  private withheld = false;

  /** Counts the namespace changes; set by the registry. */
  scope = { changes: 0 };

  /**
   * Set by the Proxy layer (Phase 2) to unsubscribe from the client lifecycle.
   * null until wired in.
   */
  lifecycleUnsub: UnsubscribeFn | null = null;

  constructor(
    private factory: SignalFactory<T>,
    private removeFromRegistry: () => void,
    private cacheOptions?: DatafnSignalCacheOptions,
    private onSubscriberChange?: LiveSignalChangeHandler<T>,
    private checkTimezones?: () => void,
  ) {
    this.bindRaw();
  }

  private bindRaw(): void {
    try {
      this.raw = this.factory();
      this.attachRaw();
    } catch (err: any) {
      this.currentError = {
        code: "INTERNAL",
        message: err?.message ?? "Signal factory failed",
        details: err,
      };
      this.raw = null;
      this.rawUnsub = null;
    }
  }

  /**
   * Follows the raw signal. Once every reader has left, it is followed only
   * until it settles on a value, so writes don't re-run its query while no
   * one reads it (the raw signal re-reads when it is followed again).
   *
   * With `absorbReplay`, a value the raw signal delivers while being
   * subscribed only updates the last value: the caller hands it to the
   * reader that is returning (derived signals build a new, equal object on
   * every subscribe, so an identity check would deliver it twice).
   */
  private attachRaw(absorbReplay = false): void {
    if (!this.raw || this.rawUnsub) return;
    let attaching = true;
    let detachOnceAttached = false;
    const onValue = (value: T) => {
      if (this.isSettling()) return;
      this.carriedTimezones = undefined;
      this.withheld = false;
      if (value !== undefined || !(this.raw?.loading || this.raw?.error)) this.dropped = false;
      if (attaching && absorbReplay) {
        this.lastValue = value;
      } else if (!(attaching && value === this.lastValue)) {
        // The raw signal delivers its cached value on subscribe; subscribers
        // already have it when it is the value they last saw.
        this.lastValue = value;
        this.deliver(value);
      }
      if (this.canDetachIdle()) {
        if (attaching) detachOnceAttached = true;
        else this.detachRaw();
      }
    };
    const raw = this.raw as DatafnSignal<T> & Partial<BatchSignal<T>>;
    const unsub = this.supportsStaleTime
      ? raw.subscribe(onValue, this.staleTimeMs ?? 0)
      : raw.subscribe(onValue);
    attaching = false;
    this.rawUnsub = unsub;
    if (detachOnceAttached && this.canDetachIdle()) this.detachRaw();
  }

  private detachRaw(): void {
    this.rawUnsub?.();
    this.rawUnsub = null;
  }

  /**
   * Every reader has left and the raw signal has settled on a value or an
   * error, so it can stop being followed. A failed first read is retried
   * when someone subscribes again.
   */
  private canDetachIdle(): boolean {
    const raw = this.raw as any;
    return (
      this.readersLeft &&
      this.subscribers.size === 0 &&
      !!raw &&
      !raw.loading &&
      (this.lastValue !== undefined || raw.error != null)
    );
  }

  /** Stops when a reader changes the namespace or the timezone, as the value is an old one then. */
  private deliver(value: T): void {
    const changes = this.namespaceChanges;
    this.subscribers.forEach((fn) => {
      if (changes === this.namespaceChanges) fn(value);
    });
  }

  private current(): T | undefined {
    return this.isSettling() ? this.keptValue() : this.raw?.get() ?? this.keptValue();
  }

  /** The last value, unless its dates may be of another timezone than the one that counts now. */
  private keptValue(): T | undefined {
    return this.isOfOtherTimezone() ? undefined : this.lastValue;
  }

  /** Whether the new raw signal reads the dates of the last value in another timezone, or cannot tell yet. */
  private isOfOtherTimezone(): boolean {
    return !!this.carriedTimezones && timezoneKeyOf(this.raw) !== this.carriedTimezones;
  }

  private isSettling(): boolean {
    this.settling &&= this.raw?.loading === true;
    return this.settling;
  }

  private unbindRaw(): void {
    this.rawUnsub?.();
    this.rawUnsub = null;
    try {
      this.raw?.dispose();
    } catch {
      // Raw signal may already be disposed by realClient.destroy() — ignore
    }
    this.raw = null;
  }

  /** Whether what was read is of a timezone that no longer counts; see SignalRegistry. */
  get isOutdated(): boolean {
    return isValueDropped(this.raw);
  }

  /**
   * Lets go of what was read in the namespace or timezone the client leaves. rebind()
   * tells the readers, once the read of the new namespace has started.
   */
  dropValue(): void {
    if (this.disposed) return;
    this.drops++;
    this.tellReaders = this.dropped = true;
    this.withheld = false;
    this.unbindRaw();
    this.lastValue = undefined;
  }

  /**
   * Rebind to a new raw signal from the factory.
   * Called by LiveSignalRegistry.rebindAll() after a context switch.
   */
  rebind(): void {
    if (this.disposed) return;
    // Already set while the last value is one of an earlier raw signal.
    if (this.raw && !this.isSettling() && this.carriedTimezones === undefined) {
      // A server may group by timezones this client never read.
      this.carriedTimezones = timezoneKeyOf(this.raw) ?? (this.lastValue === undefined ? undefined : UNKNOWN_TIMEZONES);
    }
    this.unbindRaw();
    this.currentError = null;
    this.settling = this.dropped || this.lastValue !== undefined;
    // The new raw signal loads now, even while idle, so get() moves to the
    // new context; an idle signal stops following it once it settles.
    this.bindRaw();
    this.followCarriedValue();
    // If the new raw signal already has a value (e.g. cached), emit to subscribers.
    // Note: bindRaw's internal handler also emits when raw.subscribe() delivers synchronously.
    const current = this.isSettling() ? undefined : this.raw?.get();
    const { tellReaders } = this;
    this.tellReaders = false;
    if (current !== undefined) {
      this.lastValue = current;
      this.deliver(current);
    } else if (tellReaders) {
      this.tell(undefined);
    }
  }

  /**
   * Follows the timezones of a value kept through a context switch. The
   * readers lose it while the new raw signal does not know its timezones, get
   * it back when they are the same, and it is let go of when they are not.
   */
  followCarriedValue(): void {
    if (this.lastValue === undefined || this.carriedTimezones === undefined) return;
    const next = timezoneKeyOf(this.raw);
    const wasWithheld = this.withheld;
    this.withheld = next === undefined;
    if (next === this.carriedTimezones) {
      if (wasWithheld) this.tell(this.lastValue);
      return;
    }
    if (next !== undefined) {
      this.dropped = true;
      this.lastValue = undefined;
    } else if (wasWithheld) return;
    this.drops++;
    if (!wasWithheld) this.tell(undefined);
  }

  /** Like deliver(), for a value that no read has just brought. */
  private tell(value: T | undefined): void {
    const changes = this.namespaceChanges;
    this.subscribers.forEach((fn) => {
      if (value !== undefined && changes !== this.namespaceChanges) return;
      try {
        fn(value as T);
      } catch {
        // The other readers must hear of it too
      }
    });
  }

  get(): T {
    this.touch();
    if (this.disposed && this.valueDropped) this.lastValue = undefined;
    return this.current() as T;
  }

  subscribe(handler: (value: T) => void): () => void {
    // The device may be in another timezone than at the last read. Without a
    // stale time, the read below finds out.
    if (!this.disposed && this.isIdle && (this.staleTimeMs ?? 0) > 0) this.checkTimezones?.();
    if (this.disposed) return () => {};
    const wasIdle = this.subscribers.size === 0;
    const readAlreadyRunning = (this.raw as any)?.fullReadRunning === true;
    this.touch();
    this.readersLeft = false;
    const hadValue = this.lastValue !== undefined;
    this.subscribers.add(handler);
    this.onSubscriberChange?.(this);
    // Follow the raw signal again before delivering, so its replay on
    // subscribe and the cached value reach this reader once.
    if (wasIdle) this.attachRaw(true);
    const value = this.keptValue();
    if (value !== undefined) handler(value);
    if (wasIdle && hadValue) {
      queueMicrotask(() => {
        // Skip when returning already started a re-read (a write arrived
        // while idle). A re-read of changed records only is not enough.
        const raw = this.raw as any;
        const reading = raw?.fullReadRunning ?? (raw?.refreshing || raw?.loading);
        const staleTimeMs = this.cacheOptions?.staleTimeMs ?? 0;
        const fresh = raw?.isFresh?.(staleTimeMs) === true;
        const readNeedsRetry = staleTimeMs > 0 && readAlreadyRunning && raw?.hasReadInvalidation?.();
        if (!this.disposed && this.subscribers.size > 0 && (!reading || readNeedsRetry) && !fresh) {
          void raw?.refresh?.(staleTimeMs > 0);
        }
      });
    }
    return () => {
      if (this.subscribers.delete(handler)) {
        this.touch();
        if (this.subscribers.size === 0) {
          this.readersLeft = true;
          // Keep the raw signal (and its cached result) but stop following
          // it; a read still loading detaches when it settles.
          if (this.canDetachIdle()) this.detachRaw();
        }
        this.onSubscriberChange?.(this);
      }
    };
  }

  touch(): void {
    this.lastAccessedAt = Date.now();
  }

  updateCacheOptions(options: DatafnSignalCacheOptions | undefined): void {
    if (!options) return;
    this.cacheOptions = {
      ...this.cacheOptions,
      ...options,
      // Undefined means not set, on every lookup: keep the client's default.
      staleTimeMs: options.staleTimeMs ?? this.cacheOptions?.staleTimeMs,
    };
  }

  get activeSubscriberCount(): number {
    return this.subscribers.size;
  }

  get isIdle(): boolean {
    return this.subscribers.size === 0;
  }

  get accessedAt(): number {
    return this.lastAccessedAt;
  }

  get keepAlive(): boolean {
    return this.cacheOptions?.keepAlive === true;
  }

  get idleTtlMs(): number | undefined {
    return this.cacheOptions?.idleTtlMs;
  }

  get staleTimeMs(): number | undefined {
    return this.cacheOptions?.staleTimeMs;
  }

  get supportsStaleTime(): boolean {
    const raw = this.raw as (Partial<BatchSignal<T>> & { isFresh?: unknown }) | null;
    return raw?.forwardsStaleTime === true || typeof raw?.isFresh === "function";
  }

  get loading(): boolean {
    return this.raw?.loading ?? this.tellReaders;
  }

  /** See isValueDropped() in derived.ts. */
  get valueDropped(): boolean {
    return ((this.dropped || this.isOfOtherTimezone()) && this.current() === undefined) || (this.disposed && this.disposedAt !== this.scope.changes);
  }

  /** See namespaceChanges() in derived.ts. */
  get namespaceChanges(): number {
    return this.scope.changes + this.drops;
  }

  get error(): DatafnError | null {
    return this.currentError ?? this.raw?.error ?? null;
  }

  get refreshing(): boolean {
    return this.raw?.refreshing ?? false;
  }

  get nextCursor(): string | null {
    return (this.raw as any)?.nextCursor ?? null;
  }

  /** See cancelIdleWait() in derived.ts. */
  cancelIdleWait(): void {
    if (!this.readersLeft || this.subscribers.size > 0) return;
    this.detachRaw();
    cancelIdleWait(this.raw);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposedAt = this.scope.changes;
    this.unbindRaw();
    this.lifecycleUnsub?.();
    this.lifecycleUnsub = null;
    this.removeFromRegistry();
    this.subscribers.clear();
  }
}

/** Bundlers replace `process.env.NODE_ENV`; without one, `process` may not exist. */
function isProduction(): boolean {
  try {
    return process.env.NODE_ENV === "production";
  } catch {
    return false;
  }
}

export class LiveSignalRegistry {
  private signals = new Map<string, LiveSignal<any>>();
  private warnedStaleTime = false;
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private scope = { changes: 0 };

  constructor(
    private options: {
      defaultIdleTtlMs?: number;
      defaultStaleTimeMs?: number;
      maxIdleSignals?: number;
      /** Lets go of results whose dates now count in another timezone. */
      checkTimezones?: () => void;
    } = {},
  ) {}

  getOrCreateTableSignal<T>(
    name: string,
    version: number,
    query: unknown,
    options: DatafnSignalOptions | undefined,
    factory: SignalFactory<T>,
  ): DatafnSignal<T> {
    const key = dfqlKey({ resource: name, version, ...(query as object) });
    if (this.signals.has(key)) {
      const cached = this.signals.get(key) as LiveSignal<T>;
      this.markAccessed(key, cached, options?.cache);
      return cached as DatafnSignal<T>;
    }
    let signal!: LiveSignal<T>;
    signal = new LiveSignal<T>(
      factory,
      () => this.removeSignal(key),
      this.withStaleTimeDefault(options?.cache),
      () => this.handleSubscriberChange(key, signal),
      this.options.checkTimezones,
    );
    this.trackSignal(key, signal);
    return signal;
  }

  getOrCreateKvSignal<T>(
    key: string,
    options: DatafnSignalOptions | undefined,
    factory: SignalFactory<T>,
  ): DatafnSignal<T> {
    const registryKey = `kv:${key}`;
    if (this.signals.has(registryKey)) {
      const cached = this.signals.get(registryKey) as LiveSignal<T>;
      this.markAccessed(registryKey, cached, options?.cache);
      return cached as DatafnSignal<T>;
    }
    let signal!: LiveSignal<T>;
    signal = new LiveSignal<T>(
      factory,
      () => this.removeSignal(registryKey),
      this.withStaleTimeDefault(options?.cache),
      () => this.handleSubscriberChange(registryKey, signal),
    );
    this.trackSignal(registryKey, signal);
    return signal;
  }

  getOrCreateSignal<T>(
    key: string,
    options: DatafnSignalOptions | undefined,
    factory: SignalFactory<T>,
  ): DatafnSignal<T> {
    const registryKey = `signal:${key}`;
    if (this.signals.has(registryKey)) {
      const cached = this.signals.get(registryKey) as LiveSignal<T>;
      this.markAccessed(registryKey, cached, options?.cache);
      return cached as DatafnSignal<T>;
    }
    let signal!: LiveSignal<T>;
    signal = new LiveSignal<T>(
      factory,
      () => this.removeSignal(registryKey),
      this.withStaleTimeDefault(options?.cache),
      () => this.handleSubscriberChange(registryKey, signal),
      this.options.checkTimezones,
    );
    this.trackSignal(registryKey, signal);
    return signal;
  }

  private withStaleTimeDefault(cache?: DatafnSignalCacheOptions): DatafnSignalCacheOptions {
    return { ...cache, staleTimeMs: cache?.staleTimeMs ?? this.options.defaultStaleTimeMs };
  }

  private trackSignal(key: string, signal: LiveSignal<any>): void {
    this.warnIfDroppedWhileFresh(signal);
    signal.scope = this.scope;
    this.signals.set(key, signal);
    this.scheduleIdleEviction(key, signal);
    this.evictOverflowIdleSignals();
  }

  private markAccessed(
    key: string,
    signal: LiveSignal<any>,
    cacheOptions?: DatafnSignalCacheOptions,
  ): void {
    signal.updateCacheOptions(cacheOptions);
    this.warnIfDroppedWhileFresh(signal);
    signal.touch();
    this.scheduleIdleEviction(key, signal);
    this.evictOverflowIdleSignals();
  }

  private handleSubscriberChange(key: string, signal: LiveSignal<any>): void {
    this.scheduleIdleEviction(key, signal);
    this.evictOverflowIdleSignals();
  }

  private idleTtlOf(signal: LiveSignal<any>): number {
    return signal.idleTtlMs ?? this.options.defaultIdleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  }

  /** Warns, once per client, when a signal is dropped before its result goes stale. */
  private warnIfDroppedWhileFresh(signal: LiveSignal<any>): void {
    const staleTimeMs = signal.staleTimeMs ?? 0;
    const idleTtlMs = this.idleTtlOf(signal);
    if (this.warnedStaleTime || !signal.supportsStaleTime || signal.keepAlive || staleTimeMs <= idleTtlMs) return;
    if (isProduction()) return;
    this.warnedStaleTime = true;
    console.warn(
      `[datafn] A signal's cache.staleTimeMs (${staleTimeMs}) is longer than its idleTtlMs (${idleTtlMs}): ` +
        "an unsubscribed signal is dropped after idleTtlMs, so its readers may read again before the result " +
        "goes stale. Raise cache.idleTtlMs to at least staleTimeMs.",
    );
  }

  private clearIdleTimer(key: string): void {
    const timer = this.idleTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.idleTimers.delete(key);
    }
  }

  private scheduleIdleEviction(key: string, signal: LiveSignal<any>): void {
    this.clearIdleTimer(key);
    if (!signal.isIdle || signal.keepAlive) {
      return;
    }

    const ttl = this.idleTtlOf(signal);
    if (ttl <= 0) {
      signal.dispose();
      return;
    }

    const timer = setTimeout(() => {
      if (this.signals.get(key) === signal && signal.isIdle && !signal.keepAlive) {
        signal.dispose();
      }
    }, ttl);
    (timer as any).unref?.();
    this.idleTimers.set(key, timer);
  }

  private evictOverflowIdleSignals(): void {
    const maxIdleSignals = this.options.maxIdleSignals ?? DEFAULT_MAX_IDLE_SIGNALS;
    if (maxIdleSignals < 0) {
      return;
    }

    const idleSignals = Array.from(this.signals.entries())
      .filter(([, signal]) => signal.isIdle && !signal.keepAlive)
      .sort(([, a], [, b]) => a.accessedAt - b.accessedAt);

    while (idleSignals.length > maxIdleSignals) {
      const [key, signal] = idleSignals.shift()!;
      if (this.signals.get(key) === signal && signal.isIdle && !signal.keepAlive) {
        signal.dispose();
      }
    }
  }

  private removeSignal(key: string): void {
    this.clearIdleTimer(key);
    this.signals.delete(key);
  }

  /**
   * Binds every signal to the current client. With `namespaceChanged`, all of
   * them let go of their values before the first one reads again.
   */
  rebindAll(namespaceChanged = false): void {
    if (namespaceChanged) this.scope.changes++;
    this.rebind(Array.from(this.signals.values()), namespaceChanged);
  }

  /** Lets go of the values of dates that are now read in another timezone, and reads them again. */
  followTimezones(): void {
    const signals = Array.from(this.signals.values());
    this.rebind(signals.filter((signal) => signal.isOutdated), true);
    signals.forEach((signal) => signal.followCarriedValue());
  }

  private rebind(signals: LiveSignal<any>[], dropValues: boolean): void {
    if (dropValues) signals.forEach((signal) => signal.dropValue());
    for (const signal of signals) {
      try {
        signal.rebind();
      } catch {
        // One failure must not prevent others from rebinding
      }
    }
  }

  disposeAll(): void {
    const signals = Array.from(this.signals.values());
    for (const signal of signals) {
      signal.dispose();
    }
    this.signals.clear();
  }
}
