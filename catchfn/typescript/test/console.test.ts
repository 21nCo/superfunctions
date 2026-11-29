import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsoleCollector } from "../src/collectors/console.js";
import { CONSOLE_LEVELS } from "../src/events.js";
import { expectValidEvents } from "./schema-helper.js";

type ConsoleFunction = (...args: unknown[]) => void;
const saved = Object.fromEntries(CONSOLE_LEVELS.map((level) => [level, console[level]])) as Record<string, ConsoleFunction>;
let page: Record<string, ReturnType<typeof vi.fn>>;
let collector: ConsoleCollector;

beforeEach(() => {
  // The page's own console functions, so restoration can be checked by identity.
  page = Object.fromEntries(CONSOLE_LEVELS.map((level) => [level, vi.fn()]));
  for (const level of CONSOLE_LEVELS) console[level] = page[level] as ConsoleFunction;
  collector = new ConsoleCollector(10);
});

afterEach(() => {
  // Restore the globals first, so a failed check cannot leak into later tests.
  const events = collector.collect();
  collector.stop();
  for (const level of CONSOLE_LEVELS) console[level] = saved[level] as ConsoleFunction;
  expectValidEvents(events);
});

describe("ConsoleCollector capture", () => {
  it("records every level as a v1 console event and still calls the page's console", () => {
    collector.start();
    for (const level of CONSOLE_LEVELS) console[level](`via ${level}`, 1);
    const events = collector.collect();
    expect(events.map((event) => event.level)).toEqual([...CONSOLE_LEVELS]);
    expect(events[0]).toMatchObject({ schemaVersion: 1, kind: "console", source: "console", argumentCount: 2 });
    for (const level of CONSOLE_LEVELS) expect(page[level]).toHaveBeenCalledWith(`via ${level}`, 1);
    const seqs = events.map((event) => event.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
  });

  it("keeps only metadata without inspecting page values", () => {
    const getter = vi.fn(() => "test-getter-content");
    const trap = vi.fn(() => { throw new Error("the collector touched a proxy"); });
    const payload = Object.defineProperty({}, "visible", { enumerable: true, get: getter });
    const proxy = new Proxy({}, { get: trap, ownKeys: trap, getPrototypeOf: trap });
    collector.start();
    console.log("test-raw-console-content", payload, proxy, undefined);
    console.warn();

    expect(page.log?.mock.calls[0]?.[1]).toBe(payload);
    expect(page.log?.mock.calls[0]?.[2]).toBe(proxy);
    expect(getter).not.toHaveBeenCalled();
    expect(trap).not.toHaveBeenCalled();
    const [logged, empty] = collector.collect();
    expect(logged).toMatchObject({ source: "console", argumentCount: 4 });
    expect(empty).toMatchObject({ source: "console", argumentCount: 0 });
    expect(logged).not.toHaveProperty("args");
    expect(JSON.stringify(logged)).not.toContain("test-raw-console-content");
  });

  it("accepts numeric coordinates from caller instrumentation", () => {
    expect(Reflect.set(CONSOLE_LEVELS, CONSOLE_LEVELS.length, "trace")).toBe(false);
    collector.record("warn", 2, 11, 22);
    collector.record("debug", 0, 11, Number.NaN);
    collector.record("log", -1, 11, 22);
    const [located, unlocated, ...rest] = collector.collect();
    expect(located).toMatchObject({ level: "warn", argumentCount: 2, source: "console", lineno: 11, colno: 22 });
    expect(unlocated).toMatchObject({ level: "debug", argumentCount: 0 });
    expect(unlocated).not.toHaveProperty("lineno");
    expect(unlocated).not.toHaveProperty("colno");
    expect(rest).toEqual([]);
  });

  it("does not inspect the stack for wrapped calls", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Error, "captureStackTrace");
    const read = vi.fn(() => { throw new Error("test-stack-read"); });
    Object.defineProperty(Error, "captureStackTrace", { configurable: true, get: read });
    try {
      collector.start();
      console.info("test-metadata");
    } finally {
      if (descriptor) Object.defineProperty(Error, "captureStackTrace", descriptor);
      else Reflect.deleteProperty(Error, "captureStackTrace");
    }
    expect(read).not.toHaveBeenCalled();
    expect(collector.collect()[0]).not.toHaveProperty("lineno");
  });

  it("keeps the newest maxSize events and supports maxSize 0", () => {
    collector.start();
    for (let index = 0; index < 15; index += 1) console.log(...Array(index).fill("test-message"));
    const events = collector.collect();
    expect(events).toHaveLength(10);
    expect(events[0]!.argumentCount).toBe(5);
    expect(events[9]!.argumentCount).toBe(14);

    const none = new ConsoleCollector(0);
    none.start();
    console.log("dropped");
    none.stop();
    expect(none.size()).toBe(0);
    expect(() => new ConsoleCollector(-1)).toThrow(RangeError);
  });

  it("filters by time window using the clock captured at import", async () => {
    const clock = vi.spyOn(Date, "now");
    vi.resetModules();
    try {
      const { ConsoleCollector: FreshCollector } = await import("../src/collectors/console.js");
      collector = new FreshCollector(10);
      collector.start();
      for (const time of [1_000, 2_000, 3_000]) {
        clock.mockReturnValue(time);
        console.log(...Array(time / 1_000).fill("test-message"));
      }
    } finally {
      clock.mockRestore();
    }
    expect(collector.collect({ since: 2_000 }).map((event) => event.argumentCount)).toEqual([2, 3]);
    expect(collector.collect({ since: 1_500, until: 2_000 }).map((event) => event.argumentCount)).toEqual([2]);
  });

  it("returns frozen events that callers cannot alter", () => {
    collector.start();
    console.log({ value: 1 });
    const [event] = collector.collect();
    expect(Object.isFrozen(event)).toBe(true);
  });

  it("does not double-start, clears and reports size", () => {
    collector.start();
    collector.start();
    console.log("Test");
    expect(collector.size()).toBe(1);
    collector.clear();
    expect(collector.size()).toBe(0);
    expect(collector.collect()).toEqual([]);
  });
});

describe("ConsoleCollector stop()", () => {
  it("restores exactly the functions it replaced", () => {
    collector.start();
    for (const level of CONSOLE_LEVELS) expect(console[level]).not.toBe(page[level]);
    collector.stop();
    for (const level of CONSOLE_LEVELS) expect(console[level]).toBe(page[level]);
    console.log("after stop");
    expect(collector.size()).toBe(0);
  });

  it("stays chained and inert when another library patched console after start()", () => {
    collector.start();
    const ours = console.info;
    const later = vi.fn(function (this: unknown, ...args: unknown[]) {
      return ours.apply(this, args);
    });
    console.info = later;

    collector.stop();
    expect(console.info).toBe(later);
    console.info("through the chain");
    expect(later).toHaveBeenCalledTimes(1);
    expect(page.info).toHaveBeenCalledTimes(1);
    expect(page.info).toHaveBeenCalledWith("through the chain");
    expect(collector.size()).toBe(0);

    // A new collector wraps the current chain and captures each call once.
    const next = new ConsoleCollector();
    next.start();
    console.info("captured once");
    expect(next.collect().map((event) => event.argumentCount)).toEqual([1]);
    next.stop();
    expect(console.info).toBe(later);
    expect(page.info).toHaveBeenCalledTimes(2);
  });

  it("supports overlapping collectors stopped out of order", () => {
    const a = new ConsoleCollector();
    const b = new ConsoleCollector();
    a.start();
    b.start();
    a.stop();
    console.info("after first stop");
    expect(a.size()).toBe(0);
    expect(b.size()).toBe(1);
    b.stop();
    expect(console.info).toBe(page.info);
  });
});
