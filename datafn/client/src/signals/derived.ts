import type { DatafnError, DatafnSignal } from "@datafn/core";

/** A signal that passes cancelIdleWait() on to the reads behind it. */
export type IdleCancellableSignal<TValue> = DatafnSignal<TValue> & {
  cancelIdleWait(): void;
  readonly valueDropped?: boolean;
  readonly namespaceChanges?: number;
  readonly timezoneKey?: string;
};

/**
 * Whether the signal let go of its value because the client changed its
 * namespace or the timezone of the query's dates, and has no new one yet.
 * There is nothing to derive from it then.
 */
export function isValueDropped(signal: DatafnSignal<any> | null): boolean {
  return (signal as { valueDropped?: boolean } | null)?.valueDropped === true;
}

/**
 * Names the timezones the dates behind a signal are read in; "" without dates.
 * Undefined while one is not known. A signal that does not tell, such as one
 * of a stored value, reads no dates.
 */
export function timezoneKeyOf(signal: DatafnSignal<any> | null): string | undefined {
  return signal && !("timezoneKey" in signal) ? "" : (signal as { timezoneKey?: string } | null)?.timezoneKey;
}

/** Tells whether an app's function changed the namespace or a timezone while it ran. */
function namespaceChanges(...signals: readonly DatafnSignal<any>[]): number {
  return signals.reduce((sum, signal) => sum + ((signal as any).namespaceChanges ?? 0), 0);
}

/**
 * Cancels the rate-limit wait of a signal's read when no one follows the
 * signal any more. The signal stays usable: its next subscriber reads again.
 */
export function cancelIdleWait(signal: DatafnSignal<any> | null): void {
  (signal as { cancelIdleWait?: () => void } | null)?.cancelIdleWait?.();
}

/** Internal subscription option forwarded to the queries behind a batch signal. */
export interface BatchSignal<T> extends IdleCancellableSignal<T> {
  readonly forwardsStaleTime: true;
  subscribe(handler: (value: T) => void, staleTimeMs?: number): () => void;
}

type QuerySubscription<T> = Pick<BatchSignal<T>, "subscribe">;

export function mapSignal<TSource, TValue>(
  source: DatafnSignal<TSource>,
  mapper: (value: TSource) => TValue,
): DatafnSignal<TValue> {
  let lastValue: TValue | undefined;
  let currentError: DatafnError | null = null;
  const map = (value: TSource): TValue =>
    value === undefined && isValueDropped(source) ? (undefined as TValue) : mapper(value);

  const signal: BatchSignal<TValue> = {
    forwardsStaleTime: true,
    get(): TValue {
      const changes = namespaceChanges(source);
      const value = map(source.get());
      lastValue = changes === namespaceChanges(source) ? value : undefined;
      return lastValue as TValue;
    },
    subscribe(handler: (value: TValue) => void, staleTimeMs?: number): () => void {
      return (source as QuerySubscription<TSource>).subscribe((value) => {
        try {
          const changes = namespaceChanges(source);
          const mapped = map(value);
          if (changes !== namespaceChanges(source)) return;
          lastValue = mapped;
          currentError = null;
          handler(lastValue);
        } catch (error: any) {
          currentError = {
            code: "INTERNAL",
            message: error?.message ?? "Derived signal mapping failed",
            details: error,
          };
        }
      }, staleTimeMs);
    },
    get loading(): boolean {
      return source.loading;
    },
    get error(): DatafnError | null {
      return currentError ?? source.error;
    },
    get refreshing(): boolean {
      return source.refreshing;
    },
    get nextCursor(): string | null | undefined {
      return source.nextCursor;
    },
    dispose(): void {
      source.dispose();
    },
    cancelIdleWait(): void {
      cancelIdleWait(source);
    },
    get valueDropped(): boolean {
      return isValueDropped(source);
    },
    get namespaceChanges(): number {
      return namespaceChanges(source);
    },
    get timezoneKey(): string | undefined {
      return timezoneKeyOf(source);
    },
  };
  return signal;
}

export type CombineSignalsOptions<TValue> = {
  equals?: (previous: TValue | undefined, next: TValue) => boolean;
};

export function emptySignal<TValue>(value: TValue): DatafnSignal<TValue> {
  return {
    get(): TValue {
      return value;
    },
    subscribe(handler: (value: TValue) => void): () => void {
      handler(value);
      return () => {};
    },
    get loading(): boolean {
      return false;
    },
    get error(): DatafnError | null {
      return null;
    },
    get refreshing(): boolean {
      return false;
    },
    get nextCursor(): string | null | undefined {
      return null;
    },
    dispose(): void {}
  };
}

export function combineSignals<TValue>(
  sources: readonly DatafnSignal<unknown>[],
  compute: () => TValue,
  options: CombineSignalsOptions<TValue> = {},
): DatafnSignal<TValue> {
  let lastValue: TValue | undefined;
  let currentError: DatafnError | null = null;
  let allUnsubs: Array<() => void> = [];
  let disposed = false;

  const signal: BatchSignal<TValue> = {
    forwardsStaleTime: true,
    get(): TValue {
      const changes = namespaceChanges(...sources);
      const value = signal.valueDropped ? undefined : compute();
      lastValue = changes === namespaceChanges(...sources) ? value : undefined;
      return lastValue as TValue;
    },
    subscribe(handler: (value: TValue) => void, staleTimeMs?: number): () => void {
      if (disposed) return () => {};
      let subscriptionActive = true;
      let pending = false;
      let hasEmitted = false;
      let previousValue: TValue | undefined;
      let lastChanges = -1;
      const flush = () => {
        pending = false;
        if (!subscriptionActive || disposed) return;
        try {
          const dropped = signal.valueDropped === true;
          const changes = namespaceChanges(...sources);
          if (dropped && lastChanges === changes && signal.loading) return;
          const nextValue = dropped ? (undefined as TValue) : compute();
          currentError = null;
          // Values of two namespaces are not compared.
          if (!dropped && hasEmitted && lastChanges === changes && options.equals?.(previousValue, nextValue)) return;
          if (changes !== namespaceChanges(...sources)) return;
          lastChanges = changes;
          hasEmitted = !dropped;
          previousValue = nextValue;
          lastValue = nextValue;
          handler(nextValue);
        } catch (error: any) {
          currentError = {
            code: "INTERNAL",
            message: error?.message ?? "Combined signal computation failed",
            details: error,
          };
        }
      };
      let subscribing = true;
      const scheduleEmit = () => {
        // Sources replaying their values while being subscribed are covered
        // by the first emit below.
        if (subscribing) return;
        if (signal.valueDropped) return flush();
        if (pending) return;
        pending = true;
        queueMicrotask(flush);
      };
      const unsubs = sources.map((source) =>
        (source as QuerySubscription<unknown>).subscribe(scheduleEmit, staleTimeMs),
      );
      subscribing = false;
      allUnsubs.push(...unsubs);
      // Emit now, during subscribe, like other signals replay theirs (a
      // LiveSignal re-attaching to this one folds that into the value its
      // returning reader gets once). compute() errors are caught in flush.
      flush();
      return () => {
        subscriptionActive = false;
        for (const unsub of unsubs) unsub();
        allUnsubs = allUnsubs.filter((unsub) => !unsubs.includes(unsub));
      };
    },
    get loading(): boolean {
      return sources.some((source) => source.loading);
    },
    get error(): DatafnError | null {
      return currentError ?? sources.find((source) => source.error)?.error ?? null;
    },
    get refreshing(): boolean {
      return sources.some((source) => source.refreshing);
    },
    get nextCursor(): string | null | undefined {
      return null;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const unsub of allUnsubs) unsub();
      allUnsubs = [];
      // The sources may have other readers, so they are not disposed.
      signal.cancelIdleWait();
    },
    cancelIdleWait(): void {
      sources.forEach(cancelIdleWait);
    },
    get valueDropped(): boolean {
      return sources.some(isValueDropped);
    },
    get namespaceChanges(): number {
      return namespaceChanges(...sources);
    },
    get timezoneKey(): string | undefined {
      const keys = sources.map(timezoneKeyOf);
      if (keys.includes(undefined)) return undefined;
      return keys.some(Boolean) ? JSON.stringify(keys) : "";
    },
  };
  return signal;
}
