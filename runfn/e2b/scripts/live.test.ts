import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { RunFnError } from "@runfn/core";
import { expect, it, vi } from "vitest";
import { E2BResponseError } from "../src/sdk.js";
import * as sdkModule from "../src/sdk.js";
import { guardLiveE2B, LIFE, LIVE_LABEL } from "../src/__tests__/live-guard.js";
import { apiKey, MINUTE, setup } from "../src/__tests__/fixture.js";
import { callerChild } from "./killed-caller.js";
import { livePoints } from "./points.js";
import { connect, LiveFailure, MAX_STARTS, PAUSE_LIFE, runPoints, type Point } from "./run.js";

vi.mock("node:child_process", { spy: true });
vi.mock("node:timers/promises", () => ({
  setTimeout(ms: number, value: unknown, options?: { signal?: AbortSignal }) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const abort = () => {
        clearTimeout(timer);
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      }, ms);
      signal?.addEventListener("abort", abort, { once: true });
    });
  },
}));

const request = (maxLifeMs: number) => ({ idempotencyKey: "test-operation", maxLifeMs, leaseMs: LIFE });

it("bounds the optional guard lifetime before requesting an allocation", async () => {
  const { adapter, sdk, calls, last } = setup();
  await expect(guardLiveE2B(adapter, sdk, "test-default").adapter.create(request(LIFE + 1)))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(() => guardLiveE2B(adapter, sdk, "test-over", 75 * MINUTE + 1)).toThrow(/Invalid RunFn input/);
  const live = guardLiveE2B(adapter, sdk, "test-pause", 75 * MINUTE);
  await expect(live.adapter.create(request(75 * MINUTE + 1))).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(calls).toEqual([]);
  const machine = await live.adapter.create(request(PAUSE_LIFE));
  expect(machine.leaseMs).toBe(LIFE);
  expect(last("create")[1]).toMatchObject({ timeoutMs: LIFE, metadata: { [LIVE_LABEL]: "test-pause" } });
  await live.cleanup({ verifyRun: true });
});

function example(name: string): Point {
  return {
    name, maxLifeMs: MINUTE,
    async execute({ start }) {
      await start(MINUTE);
      return "done";
    },
  };
}

function runner(provider: ReturnType<typeof setup>, signal = new AbortController().signal) {
  return { open: () => provider, plan: "pro" as const, signal, log: vi.fn() };
}

function point(name: string) {
  return livePoints(apiKey, "test-entry", "test-key-file").filter(candidate => candidate.name === name);
}

it.each([false, true])("runs the real key point with machine lost after NOT_FOUND: %s", async lost => {
  const provider = setup();
  const originalRun = provider.state.run;
  provider.state.run = async (command, options) => {
    if (command.includes("echo output")) {
      await options.onStdout?.("output\n");
      await options.onStderr?.("error\n");
      return { exitCode: 23 };
    }
    if (command === "exec -- 'env' '-0'") {
      await options.onStdout?.("HOME=/home/test-guest\0");
      return { exitCode: 0 };
    }
    if (command.includes("cp -P --reflink=auto")) {
      if (lost) for (const box of provider.boxes.values()) box.endAt = Date.now();
      return { exitCode: 74 };
    }
    return originalRun(command, options);
  };
  const options = runner(provider);
  const result = runPoints(point("key"), options);
  const verdict = "key: No key found in stdout, stderr, the returned error or the guest environment.";
  if (lost) {
    await expect(result).rejects.toMatchObject({ code: expect.stringMatching(/^(NOT_FOUND|MACHINE_LOST)$/) });
    expect(options.log).not.toHaveBeenCalledWith(verdict);
  } else {
    await result;
    expect(options.log).toHaveBeenCalledWith(verdict);
    expect(provider.calls.some(({ method, args }) => method === "run" && args[0] === "exec -- 'true'")).toBe(true);
  }
  expect(provider.boxes.size).toBe(0);
});

it.each([1_500, Infinity])("gates the second start on read-back after %s ms of list staleness", async staleMs => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const unrelated = provider.add("base", { [LIVE_LABEL]: "test-unrelated" }, MINUTE);
    const otherSnapshot = { snapshotId: "test-unrelated-snapshot", names: ["test-unrelated"] };
    provider.snapshots.push(otherSnapshot);
    let firstList: unknown;
    let firstStoppedAt: number | undefined;
    provider.state.intercept = ({ method, args }, next) => {
      if (method === "kill" && firstStoppedAt === undefined) {
        firstStoppedAt = Date.now();
        const box = provider.boxes.get(String(args[0]))!;
        firstList = [{ sandboxId: box.id, metadata: box.metadata }];
      }
      const value = next();
      if (method !== "list" || provider.count("create") !== 1) return value;
      return firstStoppedAt !== undefined && Date.now() - firstStoppedAt < staleMs ? firstList : value;
    };
    const result = runPoints([example("first"), example("second")], runner(provider)).catch(error => error);
    await vi.advanceTimersByTimeAsync(1_250);
    expect(provider.count("create")).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    if (staleMs === Infinity) {
      await expect(result).resolves.toMatchObject({ message: expect.stringContaining("Open machine IDs: test-box-2.") });
      expect(provider.count("create")).toBe(1);
    } else {
      await expect(result).resolves.toBeUndefined();
      expect(provider.count("create")).toBe(2);
    }
    expect([...provider.boxes.keys()]).toEqual([unrelated.id]);
    expect(provider.snapshots).toEqual([otherSnapshot]);
  } finally {
    vi.useRealTimers();
  }
});

it("stops at eight allocations across separate guard instances", async () => {
  const provider = setup();
  const cases = Array.from({ length: MAX_STARTS + 1 }, (_, index) => example(`test-point-${index}`));
  await expect(runPoints(cases, runner(provider))).rejects.toThrow("Machine start limit reached.");
  const creates = provider.calls.filter(call => call.method === "create");
  expect(creates).toHaveLength(MAX_STARTS);
  const labels = creates.map(({ args }) => (args[1] as { metadata: Record<string, string> }).metadata[LIVE_LABEL]);
  expect(new Set(labels).size).toBe(MAX_STARTS);
  expect(provider.boxes.size).toBe(0);
});

it("checks current ownership at the SDK kill boundary of the manual connection", async () => {
  const provider = setup();
  const sdkFactory = vi.spyOn(sdkModule, "createSdkSandbox").mockReturnValue(provider.sdk);
  try {
    const { sdk } = connect(apiKey, "test-run", "hobby");
    const foreign = provider.add("base", { [LIVE_LABEL]: "test-other" }, MINUTE);
    const own = provider.add("base", { [LIVE_LABEL]: "test-run" }, MINUTE);
    await expect(sdk.kill(foreign.id)).rejects.toMatchObject({ code: "STOP_FAILED" });
    await expect(sdk.kill(own.id)).resolves.toBe(true);
    expect(provider.calls.slice(-2).map(({ method }) => method)).toEqual(["getInfo", "kill"]);
    expect([...provider.boxes.keys()]).toEqual([foreign.id]);
  } finally {
    sdkFactory.mockRestore();
  }
});

it("reports an acknowledged stop that is absent from the list but still present by ID", async () => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const live = guardLiveE2B(provider.adapter, provider.sdk, "test-run");
    const { id } = await live.adapter.create(request(LIFE));
    provider.state.intercept = async ({ method }, next) => {
      if (method === "kill") return true;
      const reply = await next();
      return method === "list" ? [] : reply;
    };
    const cleanup = expect(live.cleanup({ verifyRun: true })).rejects.toMatchObject({
      errors: [{ code: "STOP_FAILED" }],
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await cleanup;
    expect(live.pendingMachines()).toEqual([id]);
    expect(provider.count("kill")).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it("interrupts an active point and cleans up at the 15-minute run limit", async () => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const hung: Point = {
      name: "test-long", maxLifeMs: PAUSE_LIFE, needsPro: true,
      async execute({ start, signal }) {
        await start(16 * MINUTE);
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    };
    const result = expect(runPoints([hung, example("later")], runner(provider))).rejects.toThrow("15-minute run limit reached");
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    await result;
    expect(provider.count("create")).toBe(1);
    expect(provider.count("kill")).toBe(1);
    expect(provider.boxes.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("never submits a second create or exposes provider details after a definite refusal", async () => {
  const provider = setup({ intercept({ method }, next) {
    if (method === "create") throw new E2BResponseError(402, 1_000, "test-provider-detail");
    return next();
  } });
  const options = runner(provider);
  const error = await runPoints([example("first"), example("second")], options).catch(error => error);
  expect(error).toEqual(new RunFnError("PROVIDER_BUSY"));
  expect(error).not.toHaveProperty("providerCode");
  expect(error).not.toHaveProperty("retryAfterMs");
  expect(options.log.mock.calls.flat().join("\n")).not.toContain("test-provider-detail");
  expect(provider.count("create")).toBe(1);
  expect(provider.count("listSnapshots")).toBe(1);
});

it("cleans up the child allocation when interrupted before it sends its ID", async () => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const controller = new AbortController();
    const child: Point = {
      ...example("child"),
      async execute({ run, runChild }) {
        await runChild(async () => {
          setTimeout(() => provider.add("base", { [LIVE_LABEL]: run }, MINUTE), 500);
          controller.abort(new LiveFailure("Interrupted by SIGINT."));
          controller.signal.throwIfAborted();
        });
        return "done";
      },
    };
    const result = runPoints([child, example("second")], runner(provider, controller.signal)).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(result).resolves.toMatchObject({ message: "Interrupted by SIGINT." });
    expect(provider.boxes.size).toBe(0);
    expect(provider.count("kill")).toBe(1);
    expect(provider.count("create")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("names the unresolved run after an empty nine-second allocation watch", async () => {
  vi.useFakeTimers();
  try {
    const provider = setup({ intercept({ method }, next) {
      if (method === "create") throw new TypeError("test connection lost before allocation was acknowledged");
      return next();
    } });
    const options = runner(provider);
    const result = runPoints([example("first"), example("second")], options).catch(error => error);
    await vi.advanceTimersByTimeAsync(8_750);
    expect(options.log.mock.calls.flat().join("\n")).not.toContain("cleanup");
    await vi.advanceTimersByTimeAsync(250);
    const run = options.log.mock.calls[0][0].split(" ").at(-1);
    expect(await result).toMatchObject({ message: expect.stringContaining(`cleanup unconfirmed for run ${run}`) });
    expect(provider.count("create")).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["hobby", "pro", "pause-refused", "resume-refused"] as const)("runs the real pause point on outcome %s", async outcome => {
  const provider = setup({ intercept({ method }, next) {
    if (method === "pause" && outcome === "pause-refused") throw new E2BResponseError(403, undefined, "test-plan-restricted");
    if (method === "connect" && outcome === "resume-refused") throw new E2BResponseError(401);
    return next();
  } });
  const options = { ...runner(provider), plan: outcome === "hobby" ? "hobby" as const : "pro" as const };
  const result = runPoints(point("pause"), options);
  if (outcome.endsWith("-refused")) {
    await expect(result).rejects.toMatchObject({ code: "AUTH_FAILED" });
    expect(options.log).toHaveBeenCalledWith(expect.stringContaining("Check the E2B plan and key permissions"));
    expect(options.log).not.toHaveBeenCalledWith(expect.stringContaining("skipped"));
    const refusal = outcome === "pause-refused" ? "pause" : "connect";
    const calls = provider.calls.map(call => call.method);
    expect(calls.indexOf("kill")).toBeGreaterThan(calls.indexOf(refusal));
    expect(calls.indexOf("kill")).toBeLessThan(calls.lastIndexOf("list"));
    expect(calls.slice(calls.indexOf(refusal), calls.indexOf("kill"))).not.toContain("list");
  } else {
    await result;
    const line = outcome === "hobby" ? "pause: skipped" : "pause: One machine paused and resumed";
    expect(options.log).toHaveBeenCalledWith(expect.stringContaining(line));
  }
  expect(provider.count("create")).toBe(outcome === "hobby" ? 0 : 1);
  expect(provider.count("connect")).toBe(outcome === "pro" || outcome === "resume-refused" ? 1 : 0);
  expect(provider.count("kill")).toBe(outcome === "hobby" ? 0 : 1);
  expect(provider.boxes.size).toBe(0);
});

it.each([false, true])("runs the real renewals point with early disappearance: %s", async early => {
  vi.useFakeTimers();
  try {
    const provider = setup();
    const options = runner(provider);
    if (early) setTimeout(() => provider.boxes.clear(), 2 * MINUTE - 6_000);
    const result = runPoints(point("renewals"), options).catch(error => error);
    await vi.advanceTimersByTimeAsync(2 * MINUTE + 10_000);
    if (early) {
      expect(await result).toMatchObject({ message: expect.stringContaining("not confirmed running shortly before") });
      expect(options.log).not.toHaveBeenCalledWith(expect.stringContaining("First confirmed absent"));
    } else {
      expect(await result).toBeUndefined();
      expect(options.log).toHaveBeenCalledWith(expect.stringMatching(
        /^renewals: \d+ lease extensions confirmed\. First confirmed absent at .* before the hard end\.$/));
    }
    expect(provider.count("setTimeout")).toBeGreaterThan(1);
    expect(provider.count("kill")).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("runs both sides of the real killed-caller point with a fake process boundary", async () => {
  vi.useFakeTimers();
  const provider = setup();
  const options = runner(provider);
  let finishGuest!: () => void;
  provider.state.run = async (command, { onStdout }) => {
    expect(command).toContain("exec sleep 120");
    const commandEnd = new Promise<void>(resolve => { finishGuest = resolve; });
    await onStdout?.("runfn-command-running\n");
    await commandEnd;
    return { exitCode: 137 };
  };
  let childRun: Promise<void> | undefined;
  const fakeFork = vi.mocked(fork).mockImplementation((_, args) => {
    const events = new EventEmitter();
    const kill = vi.fn((signal: NodeJS.Signals) => {
      expect(signal).toBe("SIGKILL");
      finishGuest();
      queueMicrotask(() => events.emit("exit", null, signal));
      return true;
    });
    queueMicrotask(() => {
      childRun = callerChild(apiKey, (args as string[])[1], {
        open: () => ({
          sdk: provider.sdk,
          adapter: {
            ...provider.adapter,
            get secrets() { return provider.adapter.secrets; },
            // The tested parent owns cleanup. The fake process stops sending
            // lease updates when it reports the SIGKILL exit.
            async renew(id) { return provider.boxes.get(id)!.endAt; },
          },
        }),
        send: message => events.emit("message", message),
      }).catch(error => { events.emit("error", error); });
    });
    return Object.assign(events, { kill }) as unknown as ChildProcess;
  });
  try {
    const result = runPoints(point("killed-caller"), options).catch(error => error);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await result).toBeUndefined();
    await childRun;
    expect(options.log).toHaveBeenCalledWith(expect.stringMatching(
      /^killed-caller: SIGKILL landed during a command\. First confirmed absent at .* before the hard end\.$/));
    expect(provider.count("create")).toBe(1);
    expect(provider.count("setTimeout")).toBe(0);
    expect(provider.count("kill")).toBe(0);
  } finally {
    fakeFork.mockRestore();
    vi.useRealTimers();
  }
});

it("runs the real transfer point with binary data carried by the fake SDK", async () => {
  let archive: ArrayBuffer | undefined;
  const provider = setup();
  const create = provider.sdk.create.bind(provider.sdk);
  const write = vi.fn(async (path: string, source: ReadableStream<Uint8Array>) => {
    archive = await new Response(source).arrayBuffer();
    return { path, name: path.split("/").at(-1)! };
  });
  const read = vi.fn(async () => new Response(archive).body!);
  vi.spyOn(provider.sdk, "create").mockImplementation(async (...args) => {
    const allocation = await create(...args);
    if (!allocation.guest) throw new Error("Expected the fixture to return a guest.");
    return { ...allocation, guest: { ...allocation.guest, files: { write, read } } };
  });
  const options = runner(provider);
  await runPoints(point("transfer"), options);
  expect(archive?.byteLength).toBeGreaterThan(50 * 1024 * 1024);
  expect(write).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledOnce();
  expect(options.log).toHaveBeenCalledWith("transfer: 50 MiB round trip matched by path, length and SHA-256.");
});
