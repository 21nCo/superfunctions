/**
 * Svelte store adapter tests - Phase 03
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { get } from "svelte/store";
import { toSvelteDataStore, toSvelteStore } from "../src/toSvelteStore.js";
import type { DatafnSignal, DatafnError } from "@datafn/core";

/** Helper: create a mock DatafnSignal<T> */
function createMockSignal<T>(initialValue: T) {
  let value = initialValue;
  const subscribers: Array<(val: T) => void> = [];
  let _loading = false;
  let _error: DatafnError | null = null;
  let _refreshing = false;
  let _disposed = false;

  const signal: DatafnSignal<T> = {
    get() { return value; },
    subscribe(handler: (val: T) => void) {
      subscribers.push(handler);
      return () => {
        const index = subscribers.indexOf(handler);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
    get loading() { return _loading; },
    get error() { return _error; },
    get refreshing() { return _refreshing; },
    dispose() { _disposed = true; },
  };

  const controls = {
    emit(newValue: T) {
      value = newValue;
      subscribers.forEach((sub) => sub(value));
    },
    setLoading(v: boolean) { _loading = v; },
    setError(e: DatafnError | null) { _error = e; },
    setRefreshing(v: boolean) { _refreshing = v; },
    isDisposed() { return _disposed; },
    subscriberCount() { return subscribers.length; },
  };

  return { signal, controls };
}

function createImmediateMockSignal<T>(initialValue: T) {
  const created = createMockSignal(initialValue);
  const originalSubscribe = created.signal.subscribe;
  created.signal.subscribe = (handler: (val: T) => void) => {
    const unsub = originalSubscribe(handler);
    handler(created.signal.get());
    return unsub;
  };
  return created;
}

describe("@datafn/svelte toSvelteStore — direct overload", () => {
  it("TV-SVELTE-001a: creates a store with { data, loading, error, refreshing } shape", () => {
    const { signal } = createMockSignal(10);
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ data: 10, loading: false, error: null, refreshing: false, nextCursor: null });

    unsub();
  });

  it("TV-SVELTE-001b: updates store when signal emits new value", () => {
    const { signal, controls } = createMockSignal(10);
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    expect(received[0]).toEqual({ data: 10, loading: false, error: null, refreshing: false, nextCursor: null });

    controls.emit(20);
    expect(received[1]).toEqual({ data: 20, loading: false, error: null, refreshing: false, nextCursor: null });

    controls.emit(30);
    expect(received[2]).toEqual({ data: 30, loading: false, error: null, refreshing: false, nextCursor: null });

    unsub();
  });

  it("TV-SVELTE-001c: reflects signal loading/error/refreshing state on update", () => {
    const { signal, controls } = createMockSignal("hello");
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    // Set error then emit
    controls.setError({ code: "INTERNAL", message: "oops" });
    controls.emit("world");

    expect(received[1]).toEqual({
      data: "world",
      loading: false,
      error: { code: "INTERNAL", message: "oops" },
      refreshing: false,
      nextCursor: null,
    });

    // Set refreshing then emit
    controls.setError(null);
    controls.setRefreshing(true);
    controls.emit("world2");

    expect(received[2]).toEqual({
      data: "world2",
      loading: false,
      error: null,
      refreshing: true,
      nextCursor: null,
    });

    unsub();
  });

  it("TV-SVELTE-001d: multiple subscribers work independently", () => {
    const { signal, controls } = createMockSignal("initial");
    const store = toSvelteStore(signal);

    const values1: any[] = [];
    const values2: any[] = [];

    const unsub1 = store.subscribe((val) => values1.push(val));
    const unsub2 = store.subscribe((val) => values2.push(val));

    expect(values1[0].data).toBe("initial");
    expect(values2[0].data).toBe("initial");

    controls.emit("updated");
    expect(values1[1].data).toBe("updated");
    expect(values2[1].data).toBe("updated");

    // Unsubscribe first
    unsub1();
    controls.emit("final");

    expect(values1).toHaveLength(2); // No "final"
    expect(values2[2].data).toBe("final");

    unsub2();
  });

  it("TV-SVELTE-001e: unsubscribe stops updates", () => {
    const { signal, controls } = createMockSignal(100);
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    controls.emit(200);
    expect(received).toHaveLength(2);

    unsub();
    controls.emit(300);

    expect(received).toHaveLength(2); // No 300
  });

  it("TV-SVELTE-001f: store receives loading:false alongside data when signal notifies", () => {
    const { signal, controls } = createMockSignal(undefined as any);

    // Simulate the fixed behavior: loading is false at notification time
    controls.setLoading(false);
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    // Simulate data arriving with loading already cleared (fixed behavior)
    controls.setLoading(false);
    controls.emit([{ id: "task:1" }]);

    expect(received[received.length - 1]).toEqual({
      data: [{ id: "task:1" }],
      loading: false,
      error: null,
      refreshing: false,
      nextCursor: null,
    });

    unsub();
  });

  it("does NOT dispose signal on store teardown (lifecycle managed by registry)", () => {
    const { signal, controls } = createMockSignal(42);
    const store = toSvelteStore(signal);

    // Subscribe then fully unsubscribe
    const unsub = store.subscribe(() => {});
    unsub();

    // Signal must NOT be disposed — it may be shared by multiple stores
    expect(controls.isDisposed()).toBe(false);
  });

  it("suppresses a duplicate synchronous signal emission", () => {
    const { signal } = createImmediateMockSignal(42);
    const store = toSvelteStore(signal);

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      data: 42,
      loading: false,
      error: null,
      refreshing: false,
      nextCursor: null,
    });

    unsub();
  });

  it("uses the optional data equality hook for normalized array data", () => {
    const { signal } = createImmediateMockSignal([1, 2]);
    const store = toSvelteStore(signal, {
      initialData: [],
      equals: (previous, next) =>
        Array.isArray(previous) &&
        Array.isArray(next) &&
        previous.length === next.length &&
        previous.every((value, index) => value === next[index]),
    });

    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      data: [1, 2],
      loading: false,
      error: null,
      refreshing: false,
      nextCursor: null,
    });

    unsub();
  });
});

describe("@datafn/svelte toSvelteStore — factory overload (deprecated)", () => {
  it("TV-SVELTE-002: factory overload still works", () => {
    const { signal } = createMockSignal([1, 2, 3]);

    let clientCallback: ((c: any) => void) | null = null;
    const clientRef = {
      subscribe(fn: (client: any) => void) {
        clientCallback = fn;
        // Call immediately (like subscribeClient does)
        fn({ getSignal: () => signal });
        return () => { clientCallback = null; };
      },
    };

    const store = toSvelteStore(clientRef, (c) => c.getSignal());
    const received: any[] = [];
    const unsub = store.subscribe((val) => received.push(val));

    expect(received[0]).toEqual({
      data: [1, 2, 3],
      loading: false,
      error: null,
      refreshing: false,
      nextCursor: null,
    });

    unsub();
  });

  it("TV-SVELTE-002b: factory overload does not dispose shared signals on switch or teardown", () => {
    const first = createMockSignal([1]);
    const second = createMockSignal([2]);

    let emitClient!: (client: { getSignal: () => DatafnSignal<number[]> }) => void;
    const clientRef = {
      subscribe(fn: (client: { getSignal: () => DatafnSignal<number[]> }) => void) {
        emitClient = fn;
        fn({ getSignal: () => first.signal });
        return () => {};
      },
    };

    const store = toSvelteStore(clientRef, (client) => client.getSignal());
    const unsub = store.subscribe(() => {});

    emitClient({ getSignal: () => second.signal });
    unsub();

    expect(first.controls.isDisposed()).toBe(false);
    expect(second.controls.isDisposed()).toBe(false);
  });
});

describe("@datafn/svelte toSvelteStore — deferred signal factory", () => {
  it("delays signal creation when defer is set", () => {
    vi.useFakeTimers();
    try {
      const { signal } = createMockSignal(["loaded"]);
      const factory = vi.fn(() => signal);
      const store = toSvelteStore(factory, { initialData: [], defer: 150 });
      const received: any[] = [];

      const unsub = store.subscribe((value) => received.push(value));

      expect(factory).not.toHaveBeenCalled();
      expect(received[0]).toEqual({
        data: [],
        loading: false,
        error: null,
        refreshing: false,
        nextCursor: null,
      });

      vi.advanceTimersByTime(149);
      expect(factory).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(factory).toHaveBeenCalledTimes(1);
      expect(received[1]).toEqual({
        data: ["loaded"],
        loading: false,
        error: null,
        refreshing: false,
        nextCursor: null,
      });

      unsub();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels deferred signal creation when the store unsubscribes first", () => {
    vi.useFakeTimers();
    try {
      const { signal } = createMockSignal(["loaded"]);
      const factory = vi.fn(() => signal);
      const store = toSvelteStore(factory, { initialData: [], defer: 150 });

      const unsub = store.subscribe(() => {});
      unsub();

      vi.advanceTimersByTime(150);
      expect(factory).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a store opened again after its signal let go of its value", () => {
  type Signal = DatafnSignal<string[] | undefined>;
  const clientRef = {
    subscribe(fn: (client: object) => void) {
      fn({});
      return () => {};
    },
  };
  const factoryOptions = { defer: 10 };
  const forms: [string, (signal: Signal) => { subscribe(fn: (value: any) => void): () => void }][] = [
    ["toSvelteStore(signal)", (signal) => toSvelteStore(signal)],
    ["toSvelteStore(factory)", (signal) => toSvelteStore(() => signal)],
    ["toSvelteStore(factory, defer)", (signal) => toSvelteStore(() => signal, factoryOptions)],
    ["toSvelteStore(clientRef, factory)", (signal) => toSvelteStore(clientRef, () => signal)],
    ["toSvelteDataStore(signal)", (signal) => toSvelteDataStore(signal)],
    ["toSvelteDataStore(factory)", (signal) => toSvelteDataStore(() => signal)],
    ["toSvelteDataStore(factory, defer)", (signal) => toSvelteDataStore(() => signal, factoryOptions)],
    ["toSvelteDataStore(clientRef, factory)", (signal) => toSvelteDataStore(clientRef, () => signal)],
  ];
  /** The data of either kind of store. */
  const dataOf = (value: any) => (value && !Array.isArray(value) ? value.data : value);

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A store that has shown `["old"]` and was closed before the signal dropped it. */
  function reopen(create: (typeof forms)[number][1]) {
    const { signal, controls } = createMockSignal<string[] | undefined>(["old"]);
    const store = create(signal);
    const close = store.subscribe(() => {});
    vi.advanceTimersByTime(10);
    controls.emit(["old"]);
    expect(dataOf(get(store))).toEqual(["old"]);
    close();

    controls.setLoading(true);
    controls.emit(undefined);
    const values: any[] = [];
    store.subscribe((value) => values.push(value));
    return { controls, values };
  }

  it.each(forms)("%s starts with no data and then shows the next value", (_name, create) => {
    const { controls, values } = reopen(create);
    vi.advanceTimersByTime(10);
    expect(values.map(dataOf)).toEqual(values.map(() => undefined));
    controls.setLoading(false);
    controls.emit(["new"]);
    expect(dataOf(values.at(-1))).toEqual(["new"]);
    expect(values.map(dataOf)).not.toContainEqual(["old"]);
  });

  it.each(forms)("%s shows no data when the next read fails", (_name, create) => {
    const { controls, values } = reopen(create);
    vi.advanceTimersByTime(10);
    const error = { code: "INTERNAL" as const, message: "Test read failed" };
    controls.setLoading(false);
    controls.setError(error);
    controls.emit(undefined);
    expect(values.map(dataOf)).toEqual(values.map(() => undefined));
    if (values.at(-1)) expect(values.at(-1)).toMatchObject({ loading: false, error });
  });

  it.each(forms)("%s passes undefined on to an open view", (_name, create) => {
    const { signal, controls } = createMockSignal<string[] | undefined>(["old"]);
    const values: any[] = [];
    create(signal).subscribe((value) => values.push(value));
    vi.advanceTimersByTime(10);
    controls.emit(undefined);
    expect(dataOf(values.at(-1))).toBeUndefined();
  });

  const sameLength = { equals: (a?: string[], b?: string[]) => a?.length === b?.length };
  it.each([
    ["toSvelteStore", (signal: Signal) => toSvelteStore(signal, sameLength)],
    ["toSvelteStore(factory)", (signal: Signal) => toSvelteStore(() => signal, sameLength)],
    ["toSvelteDataStore", (signal: Signal) => toSvelteDataStore(signal, sameLength)],
    ["toSvelteDataStore(clientRef)", (signal: Signal) => toSvelteDataStore(clientRef, () => signal, sameLength)],
  ])("%s shows the next value even when an equality hook calls it equal", (_name, create) => {
    const { signal, controls } = createMockSignal<string[] | undefined>(["old"]);
    const store = create(signal) as any;
    store.subscribe(() => {})();
    controls.emit(["new"]);
    expect(dataOf(get(store))).toEqual(["new"]);
  });

  it.each([
    ["toSvelteStore(signal)", (signal: Signal, options: any) => toSvelteStore(signal, options)],
    ["toSvelteDataStore(signal)", (signal: Signal, options: any) => toSvelteDataStore(signal, options)],
    ["toSvelteDataStore(factory)", (signal: Signal, options: any) => toSvelteDataStore(() => signal, options)],
    ["toSvelteDataStore(clientRef, factory)", (signal: Signal, options: any) => toSvelteDataStore(clientRef, () => signal, options)],
  ])("%s shows initialData and the next value even when an equality hook calls them equal", (_name, create) => {
    const { signal, controls } = createMockSignal<string[] | undefined>(["old"]);
    const values: any[] = [];
    create(signal, { ...sameLength, initialData: ["placeholder"] }).subscribe((value: any) => values.push(value));
    controls.emit(undefined);
    expect(dataOf(values.at(-1))).toEqual(["placeholder"]);
    controls.emit(["new"]);
    expect(dataOf(values.at(-1))).toEqual(["new"]);
  });

  it.each([{ notes: "none" }, null, 0, ""])("shows the initialData %j even when an equality hook calls it equal", (initialData) => {
    const { signal, controls } = createMockSignal<any>({ notes: "old" });
    const store = toSvelteDataStore(signal, { initialData, equals: () => true });
    const values: unknown[] = [];
    store.subscribe((value) => values.push(value));
    controls.emit(undefined);
    controls.emit({ notes: "new" });
    expect(values).toEqual([{ notes: "old" }, initialData, { notes: "new" }]);
  });

  it("follows its own signal when a row is the initialData of another store", () => {
    const row = { notes: "old" };
    const { signal, controls } = createMockSignal<any>(row);
    toSvelteDataStore(() => signal, { initialData: row });
    const values: unknown[] = [];
    toSvelteDataStore(signal, { equals: () => true }).subscribe((value) => values.push(value));
    controls.emit(undefined);
    controls.emit({ notes: "new" });
    expect(values).toEqual([row, undefined, { notes: "new" }]);
  });

  it.each([
    ["toSvelteStore", (signal: Signal) => toSvelteStore(signal)],
    ["toSvelteDataStore", (signal: Signal) => toSvelteDataStore(signal)],
  ])("%s opens with no data when reading the signal throws", (_name, create) => {
    const { signal } = createMockSignal<string[] | undefined>(["old"]);
    const store = create(signal) as any;
    store.subscribe(() => {})();
    signal.get = () => { throw new Error("Test mapping failed"); };
    expect(dataOf(get(store))).toBeUndefined();
  });
});
