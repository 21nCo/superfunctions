import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { Logger, redactSecFn, type LogEvent, type Sink } from "../src/index.js";

function capture() {
  const events: LogEvent[] = [];
  const sink: Sink = (batch) => {
    events.push(...batch);
  };
  return { events, sink };
}

const quiet: Sink = () => undefined;

describe("attached sinks", () => {
  it("releases unrelated sinks when a completed detach is retained", async () => {
    setFlagsFromString("--expose_gc");
    const collect = runInNewContext("gc") as () => void;
    setFlagsFromString("--no-expose_gc");
    const [detach, reference] = (() => {
      const logger = new Logger({ name: "app", sinks: [quiet] });
      const detach = logger.addSink(() => undefined);
      const sink: Sink = () => undefined;
      logger.addSink(sink);
      return [detach, new WeakRef(sink)] as const;
    })();

    detach();
    await new Promise<void>((resolve) => setImmediate(resolve));
    collect();

    expect(reference.deref()).toBeUndefined();
    detach();
  });

  it("shares attachments with existing and later children and detaches idempotently", async () => {
    const { events, sink } = capture();
    const parent = new Logger({ name: "parent", sinks: [quiet] });
    const before = parent.child({ name: "before" });
    const detach = parent.addSink(sink);
    const after = parent.child({ name: "after" });
    before.info("one");
    after.info("two");
    parent.info("three");
    await parent.flush();
    expect(events.map((event) => event.name)).toEqual(["before", "after", "parent"]);
    detach();
    detach();
    before.info("ignored");
    after.info("ignored");
    expect(events).toHaveLength(3);
  });

  it("waits for asynchronous delivery accepted before the detach and reports its failure", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onError = vi.fn();
    const parent = new Logger({ name: "parent", sinks: [quiet], onError });
    const detach = parent.addSink(async () => {
      await gate;
      throw new Error("storage unavailable");
    });
    parent.child({}).info("pending");
    detach();
    let finished = false;
    const flushing = parent.flush().finally(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    release();
    await flushing;
    expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual(["storage unavailable"]);
  });

  it("delivers redacted copies and flushes attached buffered sinks", async () => {
    const { events, sink } = capture();
    const flush = vi.fn(async () => undefined);
    const parent = new Logger({ name: "parent", sinks: [quiet], pipeline: [redactSecFn()] });
    parent.addSink((batch) => {
      batch[0].msg = "mutated";
    });
    const detach = parent.addSink(Object.assign(sink, { flush }));
    parent.info("safe", { password: "test-password" });
    const flushing = parent.flush();
    detach(); // A sink detached while flush() runs is still flushed.
    await flushing;
    expect(events[0].msg).toBe("safe");
    expect(JSON.stringify(events)).not.toContain("test-password");
    expect(flush).toHaveBeenCalledOnce();
  });

  it.each([
    { order: "healthy first", asyncDelivery: false, useChild: false },
    { order: "failing first", asyncDelivery: false, useChild: false },
    { order: "healthy first", asyncDelivery: true, useChild: false },
    { order: "healthy first", asyncDelivery: false, useChild: true },
  ])("flushes fallback events ($order, async: $asyncDelivery, child: $useChild)", async ({
    order, asyncDelivery, useChild,
  }) => {
    const initialFailure = new Error("primary sink unavailable");
    const fallbackFailure = new Error("fallback unavailable");
    const { events: buffered, sink: buffer } = capture();
    const persisted: LogEvent[] = [];
    const deliver = asyncDelivery ? async (batch: LogEvent[]) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      buffer(batch);
    } : buffer;
    const healthy = Object.assign(deliver, {
      async flush() {
        persisted.push(...buffered.splice(0));
      },
    });
    const failing = Object.assign(() => undefined, {
      flush: () => { throw fallbackFailure; },
    });
    const primary = Object.assign(() => undefined, {
      flush: () => { throw initialFailure; },
    });
    let detachFailing!: () => void;
    const logger = new Logger({
      name: "app",
      sinks: [primary],
      onError: (error) => {
        if (error === initialFailure) {
          if (order === "healthy first") logger.addSink(healthy);
          detachFailing = logger.addSink(failing);
          if (order === "failing first") logger.addSink(healthy);
        } else if (error === fallbackFailure) {
          detachFailing();
          (useChild ? child : logger).error("fallback failed");
        }
      },
    });
    const child = logger.child({ name: "child" });

    await logger.flush();

    expect(persisted.map((event) => [event.name, event.msg])).toEqual([
      [useChild ? "child" : "app", "fallback failed"],
    ]);
    expect(buffered).toEqual([]);
  });

  it("flushes a configured and attached sink again when a later flush logs to it", async () => {
    const { events: buffered, sink } = capture();
    const written: LogEvent[] = [];
    const flush = vi.fn(async () => {
      written.push(...buffered.splice(0));
    });
    const healthy = Object.assign(sink, { flush });
    const failing = Object.assign(() => undefined, {
      flush: () => { throw new Error("flush failed"); },
    });
    const logger = new Logger({
      name: "app",
      sinks: [healthy, healthy, failing],
      onError: () => logger.error("fallback event"),
    });
    logger.addSink(healthy);

    await logger.flush();

    expect(flush).toHaveBeenCalledTimes(3);
    expect(written.map((event) => event.msg)).toEqual(["fallback event"]);
  });

  it.each([
    { order: "logging first", useChild: false },
    { order: "buffering first", useChild: false },
    { order: "logging first", useChild: true },
  ])("flushes async configured attachments ($order, child: $useChild)", async ({ order, useChild }) => {
    const { events: buffered, sink: buffer } = capture();
    const written: LogEvent[] = [];
    const healthy = Object.assign(async (batch: LogEvent[]) => {
      await Promise.resolve();
      buffer(batch);
    }, {
      async flush() {
        written.push(...buffered.splice(0));
      },
    });
    const logging = Object.assign(() => undefined, {
      async flush() {
        source.info("from a configured flush");
      },
    });
    const sinks = order === "logging first" ? [logging, healthy] : [healthy, logging];
    const logger = new Logger({ name: "parent", sinks });
    const source = useChild ? logger.child({ name: "child" }) : logger;
    logger.addSink(healthy);

    await logger.flush();

    expect(written.map((event) => [event.name, event.msg])).toEqual([
      [useChild ? "child" : "parent", "from a configured flush"],
    ]);
    expect(buffered).toEqual([]);
  });

  it("ends after 16 rounds when an attached sink logs on every flush", async () => {
    const logger = new Logger({ name: "app", sinks: [quiet] });
    const flush = vi.fn(async () => logger.info("still logging"));
    logger.addSink(Object.assign(() => undefined, { flush }));

    await logger.flush();

    expect(flush).toHaveBeenCalledTimes(16);
  });

  it("flushes a sink configured while flush() waits for a failing one", async () => {
    const { events, sink } = capture();
    const flush = vi.fn(async () => undefined);
    const sinks: Sink[] = [
      async (batch) => {
        if (batch[0].msg === "accepted") throw new Error("storage unavailable");
      },
    ];
    const logger = new Logger({
      name: "app",
      sinks,
      onError: () => {
        sinks.push(Object.assign(sink, { flush }));
        logger.error("switched to the fallback");
      },
    });
    logger.info("accepted");
    await logger.flush();
    expect(events.map((event) => event.msg)).toEqual(["switched to the fallback"]);
    expect(flush).toHaveBeenCalledOnce();
  });

  it("does not flush a configured sink removed while flush() waits", async () => {
    const retired = vi.fn(async () => undefined);
    const fallback = vi.fn(async () => undefined);
    const failing: Sink = async () => {
      throw new Error("storage unavailable");
    };
    const sinks: Sink[] = [Object.assign(failing, { flush: retired })];
    const logger = new Logger({
      name: "app",
      sinks,
      onError: () => {
        sinks.splice(0, sinks.length, Object.assign(capture().sink, { flush: fallback }));
      },
    });
    logger.info("accepted");
    await logger.flush();
    expect(retired).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledOnce();
  });

  it("flushes a configured replacement installed by a synchronous flush failure", async () => {
    const { events: buffered, sink } = capture();
    const written: LogEvent[] = [];
    const replacement = Object.assign(sink, {
      flush() {
        written.push(...buffered.splice(0));
      },
    });
    const failing = Object.assign(() => undefined, {
      flush() {
        throw new Error("storage unavailable");
      },
    });
    const sinks: Sink[] = [failing, quiet];
    const logger = new Logger({
      name: "app",
      sinks,
      onError: () => {
        sinks[1] = replacement;
        logger.info("switched to the fallback");
      },
    });
    await logger.flush();
    expect(written.map((event) => event.msg)).toEqual(["switched to the fallback"]);
  });

  it("flushes an attached fallback that buffers an event after a synchronous flush failure", async () => {
    const { events, sink } = capture();
    const flush = vi.fn();
    const failing = Object.assign(() => undefined, {
      flush() {
        throw new Error("storage unavailable");
      },
    });
    const logger = new Logger({
      name: "app",
      sinks: [failing],
      onError: () => {
        logger.addSink(Object.assign(sink, { flush }));
        logger.info("switched to the fallback");
      },
    });

    await logger.flush();

    expect(events.map((event) => event.msg)).toEqual(["switched to the fallback"]);
    expect(flush).toHaveBeenCalledOnce();
  });

  it.each(["configured", "attached", "async attached"])(
    "flushes a new fallback after async delivery following a %s flush failure",
    async (source) => {
      const buffered: LogEvent[] = [];
      const written: LogEvent[] = [];
      const fallback = Object.assign(
        async (batch: LogEvent[]) => {
          await Promise.resolve();
          buffered.push(...batch);
        },
        {
          flush: vi.fn(async () => {
            written.push(...buffered.splice(0));
          }),
        },
      );
      const unavailable = new Error("storage unavailable");
      const flush = source === "async attached" ? () => Promise.reject(unavailable) : () => {
        throw unavailable;
      };
      const failing = Object.assign(() => undefined, { flush });
      let detachFailing: (() => void) | undefined;
      const logger = new Logger({
        name: "app",
        sinks: [source === "configured" ? failing : quiet],
        onError: () => {
          detachFailing?.();
          logger.addSink(fallback);
          logger.info("switched to the fallback");
        },
      });
      if (source !== "configured") detachFailing = logger.addSink(failing);

      await logger.flush();

      expect(written.map((event) => event.msg)).toEqual(["switched to the fallback"]);
      expect(fallback.flush).toHaveBeenCalledOnce();
    },
  );

  it("reports synchronous attached sink failures without interrupting other sinks", async () => {
    const { events, sink } = capture();
    const onError = vi.fn();
    const parent = new Logger({ name: "parent", sinks: [quiet], onError });
    parent.addSink(() => {
      throw new Error("sync failure");
    });
    parent.addSink(sink);
    expect(() => parent.info("accepted")).not.toThrow();
    expect(events).toHaveLength(1);
    await parent.flush();
    expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual(["sync failure"]);
  });

  it.each([
    ["configured", false],
    ["configured", true],
    ["attached", false],
    ["attached", true],
  ])("gives a fallback appended when a %s sink throws the same event once (also attached: %s)", (fails, alsoAttached) => {
    const { events, sink } = capture();
    const failing: Sink = (batch) => {
      batch[0].msg = "mutated";
      throw new Error("storage unavailable");
    };
    const sinks: Sink[] = [fails === "configured" ? failing : quiet];
    const logger = new Logger({ name: "app", sinks, onError: () => void sinks.push(sink) });
    if (fails === "attached") logger.addSink(failing);
    if (alsoAttached) logger.addSink(sink);
    logger.info("accepted");
    expect(events.map((event) => event.msg)).toEqual(["accepted"]);
  });

  it("delivers to an appended fallback without replaying retained sinks after a removal", () => {
    const retained = capture();
    const fallback = capture();
    const sinks = [quiet, retained.sink];
    const logger = new Logger({
      name: "app",
      sinks,
      onError: () => {
        sinks.shift();
        sinks.push(fallback.sink);
      },
    });
    logger.addSink(() => {
      throw new Error("storage unavailable");
    });

    logger.info("accepted");

    expect(retained.events.map((event) => event.msg)).toEqual(["accepted"]);
    expect(fallback.events.map((event) => event.msg)).toEqual(["accepted"]);
  });

  it("reads a configured sink getter once when attachment delivery succeeds", () => {
    const primary = vi.fn(quiet);
    const alternate = vi.fn(quiet);
    const attached = vi.fn(quiet);
    const readSink = vi.fn(() => primary).mockReturnValueOnce(primary).mockReturnValueOnce(alternate);
    const sinks = [quiet];
    Object.defineProperty(sinks, 0, { get: readSink });
    const logger = new Logger({ name: "app", sinks });
    logger.addSink(attached);

    logger.info("accepted");

    expect(readSink).toHaveBeenCalledOnce();
    expect(primary).toHaveBeenCalledOnce();
    expect(alternate).not.toHaveBeenCalled();
    expect(attached).toHaveBeenCalledOnce();
  });

  it("reports a configured entry that is not a sink and still delivers to the others", () => {
    const { events, sink } = capture();
    const onError = vi.fn();
    const logger = new Logger({ name: "app", sinks: [undefined as never, sink], onError });
    logger.addSink(sink);
    logger.info("accepted");
    expect(events).toHaveLength(1);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("gives a sink attached when another throws later events only", () => {
    const { events, sink } = capture();
    const failing: Sink = () => {
      throw new Error("storage unavailable");
    };
    const logger = new Logger({ name: "app", sinks: [failing], onError: () => void logger.addSink(sink) });
    logger.info("first");
    logger.info("second");
    expect(events.map((event) => event.msg)).toEqual(["second"]);
  });

  it("reference-counts duplicate attachments without duplicate delivery", () => {
    const { events, sink } = capture();
    const parent = new Logger({ name: "parent", sinks: [quiet] });
    const first = parent.addSink(sink);
    const second = parent.child({}).addSink(sink);
    parent.info("once");
    expect(events).toHaveLength(1);
    first();
    first();
    parent.info("still attached");
    expect(events).toHaveLength(2);
    second();
    parent.info("detached");
    expect(events).toHaveLength(2);
  });

  it("delivers once to a sink that is configured and attached, and keeps it after the detach", () => {
    const { events, sink } = capture();
    const logger = new Logger({ name: "app", sinks: [sink] });
    const detach = logger.addSink(sink);
    logger.info("once");
    detach();
    logger.info("still configured");
    expect(events.map((event) => event.msg)).toEqual(["once", "still configured"]);
  });

  it("delivers once to an attached sink that is configured twice", async () => {
    const { events, sink } = capture();
    const flush = vi.fn(async () => undefined);
    const buffered = Object.assign(sink, { flush });
    const logger = new Logger({ name: "app", sinks: [buffered, quiet, buffered] });
    logger.addSink(buffered);
    logger.info("once");
    await logger.flush();
    expect(events).toHaveLength(1);
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it("finishes the current delivery when a sink detaches another", () => {
    const { events, sink } = capture();
    const logger = new Logger({ name: "app", sinks: [() => detach()] });
    const detach: () => void = logger.addSink(sink);
    logger.info("first");
    logger.info("second");
    expect(events.map((event) => event.msg)).toEqual(["first"]);
  });

  it("rejects a sink that is not a function", () => {
    const logger = new Logger({ name: "app", sinks: [quiet] });
    expect(() => logger.addSink({} as never)).toThrow(TypeError);
  });

  it("delivers through a configured list's own iterator, as often as events are logged", () => {
    const first = capture();
    const second = capture();
    const attached = capture();
    const fallback = capture();
    let turn = 0;
    let next = 0;
    // Gives one of its sinks per iteration, in turn.
    class Rotation extends Array<Sink> {
      override *[Symbol.iterator](): Generator<Sink, undefined, unknown> {
        const sink = this[next];
        turn++;
        next = (next + 1) % this.length;
        yield sink;
        return undefined;
      }
    }
    const sinks = Rotation.of(first.sink, second.sink);
    const logger = new Logger({ name: "app", sinks, onError: () => void sinks.push(fallback.sink) });
    logger.info("one");
    logger.info("two");
    const detach = logger.addSink(attached.sink);
    const detachFailing = logger.addSink(() => {
      throw new Error("storage unavailable");
    });
    logger.info("three");
    detachFailing();
    logger.info("four");
    detach();
    logger.info("five");
    const messages = (events: LogEvent[]) => events.map((event) => event.msg);
    expect(messages(first.events)).toEqual(["one", "three"]);
    expect(messages(second.events)).toEqual(["two", "four"]);
    expect(messages(attached.events)).toEqual(["three", "four"]);
    expect(messages(fallback.events)).toEqual(["five"]);
    expect(turn).toBe(5);
  });

  it("filters appended fallback sinks through the configured iterator", () => {
    const enabled = capture();
    const disabled = capture();
    const fallback = capture();
    class FilteredSinks extends Array<Sink> {
      override *[Symbol.iterator](): Generator<Sink, undefined, unknown> {
        for (const sink of super.values()) {
          if (sink !== disabled.sink) yield sink;
        }
        return undefined;
      }
    }
    const sinks = FilteredSinks.of(enabled.sink);
    const logger = new Logger({
      name: "app",
      sinks,
      onError: () => void sinks.push(disabled.sink, enabled.sink, fallback.sink),
    });
    const detach = logger.addSink(() => {
      throw new Error("storage unavailable");
    });

    logger.info("accepted");
    detach();
    logger.info("next");

    expect(disabled.events).toHaveLength(0);
    expect(enabled.events.map((event) => event.msg)).toEqual(["accepted", "next", "next"]);
    expect(fallback.events.map((event) => event.msg)).toEqual(["next"]);
  });

  it("flushes a sink configured twice twice when its attachment is detached meanwhile", async () => {
    const flush = vi.fn(async () => undefined);
    const buffered: Sink = Object.assign(() => undefined, { flush });
    const slow: Sink = async () => {
      await Promise.resolve();
      detach();
    };
    const logger = new Logger({ name: "app", sinks: [buffered, slow, buffered] });
    const detach = logger.addSink(buffered);
    logger.info("pending");
    await logger.flush();
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it("counts the losses of an attached sink in stats() while it is attached", () => {
    const failing: Sink = () => {
      throw new Error("storage unavailable");
    };
    const logger = new Logger({ name: "app", sinks: [quiet], onError: () => undefined });
    const detach = logger.addSink(failing);
    logger.addSink(quiet);
    logger.child({}).info("lost");
    expect(logger.stats().sinks.map(({ sink, dropped }) => [sink, dropped.sink_failed])).toEqual([
      ["quiet", 0],
      ["failing", 1],
    ]);
    detach();
    expect(logger.stats().sinks).toHaveLength(1);
  });
});
