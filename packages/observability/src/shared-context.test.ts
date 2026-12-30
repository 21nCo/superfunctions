import * as v8 from "node:v8";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createObservability, type RequestObservationContext } from "./index.js";

type NewContext = () => RequestObservationContext;

// Each load is a separate copy of the package, with its own module state.
const copies: Array<[file: string, load: () => Promise<NewContext>]> = [
  ["index.ts", async () => {
    vi.resetModules();
    const copy = await import("./index.js");
    return () => {
      const observer = copy.createObservability();
      return {
        run: (request, work) => observer.runWithRequest(request, work),
        get: () => observer.getCurrentRequest(),
      };
    };
  }],
  ["node.ts", async () => {
    vi.resetModules();
    const copy = await import("./node.js");
    return () => copy.createAsyncLocalRequestContext();
  }],
];

const request = (requestId: string) => createObservability().startRequest({ requestId });
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe.each(copies)("shared request context of %s", (_file, load) => {
  let newContext: NewContext;

  beforeEach(async () => {
    newContext = await load();
  });

  afterEach(() => {
    vi.doUnmock("node:async_hooks");
    vi.resetModules();
  });

  describe.each([
    ["one copy of the package", async () => newContext()],
    ["two loaded copies of the package", async () => (await load())()],
  ])("with two instances from %s", (_copies, newOther) => {
    it.each(["A around B", "B around A"])("keeps each instance's own request: %s", async order => {
      const pair = [newContext(), await newOther()];
      const [outer, inner] = order === "A around B" ? pair : pair.reverse();
      const outerRequest = request("outer");
      const innerRequest = request("inner");
      const expectCurrent = async (...expected: unknown[]) => {
        expect([outer.get(), inner.get()]).toEqual(expected);
        await tick();
        expect([outer.get(), inner.get()]).toEqual(expected);
      };

      await outer.run(outerRequest, async () => {
        await expectCurrent(outerRequest, undefined);
        await inner.run(innerRequest, () => expectCurrent(outerRequest, innerRequest));
        await expectCurrent(outerRequest, undefined);
      });
      await expectCurrent(undefined, undefined);
    });

    it("keeps requests that run at the same time apart", async () => {
      const contexts = [newContext(), await newOther()];
      const runs = [0, 0, 1, 1].map((own, index) => ({ own, request: request(`request-${index}`) }));
      let started = 0;
      let release!: () => void;
      const allStarted = new Promise<void>(resolve => { release = resolve; });

      await Promise.all(runs.map(run => contexts[run.own].run(run.request, async () => {
        if (++started === runs.length) release();
        await allStarted;
        await tick();
        expect(contexts[run.own].get()).toBe(run.request);
        expect(contexts[1 - run.own].get()).toBeUndefined();
      })));
    });
  });

  it("uses the inner request of an instance inside itself, then the outer one again", async () => {
    const context = newContext();
    const outerRequest = request("outer");
    const innerRequest = request("inner");
    const expectCurrent = async (expected: unknown) => {
      expect(context.get()).toBe(expected);
      await tick();
      expect(context.get()).toBe(expected);
    };

    await context.run(outerRequest, async () => {
      await context.run(innerRequest, () => expectCurrent(innerRequest));
      await expectCurrent(outerRequest);
    });
    await expectCurrent(undefined);
  });

  it.each([
    ["thrown", () => { throw new Error("work failed"); }],
    ["rejected", async () => { await tick(); throw new Error("work failed"); }],
  ])("passes on a %s error and keeps the outer request", async (_kind, fail) => {
    const outer = newContext();
    const inner = newContext();
    const outerRequest = request("outer");

    await outer.run(outerRequest, async () => {
      for (const failing of [inner, outer]) {
        await expect(failing.run(request("failing"), fail)).rejects.toThrow("work failed");
        expect(outer.get()).toBe(outerRequest);
        expect(inner.get()).toBeUndefined();
      }
    });
  });

  it("constructs no more storage objects for 1,000 more instances", async () => {
    const actual = await vi.importActual<typeof import("node:async_hooks")>("node:async_hooks");
    let constructed = 0;
    class CountedStorage<T> extends actual.AsyncLocalStorage<T> {
      constructor() {
        super();
        constructed += 1;
      }
    }
    vi.doMock("node:async_hooks", () => ({ ...actual, AsyncLocalStorage: CountedStorage }));
    newContext = await load();

    await newContext().run(request("first"), tick);
    expect(constructed).toBe(1);
    for (let index = 0; index < 1_000; index += 1) {
      await newContext().run(request(`request-${index}`), () => undefined);
    }
    expect(constructed).toBe(1);
  });

  // Node 18 has no v8.queryObjects; the constructor count above runs there too.
  it.skipIf(typeof v8.queryObjects !== "function")("leaves no storage objects in memory after 1,000 more instances", async () => {
    const { AsyncLocalStorage } = await vi.importActual<typeof import("node:async_hooks")>("node:async_hooks");
    // Collects garbage first, so it counts only the objects something still holds.
    const inMemory = () => v8.queryObjects(AsyncLocalStorage, { format: "count" }) as unknown as number;

    await newContext().run(request("first"), tick);
    const before = inMemory();
    for (let index = 0; index < 1_000; index += 1) {
      await newContext().run(request(`request-${index}`), () => undefined);
    }
    await tick();
    expect(inMemory() - before).toBe(0);
  });
});
