import { EventEmitter } from "node:events";
import type { fork } from "node:child_process";
import { expect, it, vi } from "vitest";
import { apiKey, errorBody, exit, failure, frame, lifeLabels, machineId, sse } from "../src/__tests__/fixture.js";
import { confirmLeaseGone, credentials, killedCaller, stoppedCommand } from "./points.js";
import { MAX_STARTS, MINUTE, openSession, runPoints, type Point, type PointSession } from "./run.js";

vi.mock("node:timers/promises", () => ({
  setTimeout(ms: number, value: unknown, options?: { signal?: AbortSignal }) {
    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      if (signal?.aborted) return reject(signal.reason);
      const abort = () => { clearTimeout(timer); reject(signal!.reason); };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      }, ms);
      signal?.addEventListener("abort", abort, { once: true });
    });
  },
}));

const vault = { name: "RUNFN_TEST_VAULT", value: "test-vault" };
const secret = { name: "RUNFN_TEST_SECRET", value: "test-secret" };

function fixture({ problem }: { problem?: "refuse" | "open create" | "missing secret" | "leak" | "ignore stop" | "dies with caller" } = {}) {
  let box: { metadata: Record<string, string>; vault: boolean; createdAt: number; deleteAt: number } | undefined;
  let marked = false;
  let complete: ReadableStreamDefaultController<Uint8Array> | undefined;
  const starts: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const calls: string[] = [];
  const log = vi.fn();
  const expiry = () => box?.deleteAt ?? 0;

  function place(metadata: Record<string, string>, withVault: boolean, duration: number) {
    if (box) throw new Error("Test attempted to allocate two machines.");
    const createdAt = Date.now();
    box = { metadata, vault: withVault, createdAt, deleteAt: createdAt + duration };
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname: path } = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(method + " " + path);
    if (box && expiry() <= Date.now()) box = undefined;
    if (method === "POST" && path === "/v1/machines") {
      const body = JSON.parse(String(init?.body));
      starts.push(body);
      if (problem === "refuse") return failure(429, "no_capacity");
      place(body.metadata, body.vault, body.deleteAfterSeconds * 1_000);
      if (problem === "open create") return new Promise<Response>(() => {});
      return Response.json({ id: "op_test_create", machineId, type: "create", state: "succeeded" }, { status: 202 });
    }
    const detail = box && {
      ...box, id: machineId, state: "running", createdAt: new Date(box.createdAt).toISOString(),
      deleteAt: new Date(box.deleteAt).toISOString(),
    };
    if (path === "/v1/machines") return Response.json({ machines: detail ? [detail] : [], nextCursor: null });
    if (path === "/v1/machines/" + machineId) {
      if (!detail) return failure(404, "not_found");
      if (method === "DELETE") {
        deleted.push(machineId);
        box = undefined;
        if (marked && complete) {
          complete.enqueue(Buffer.from(exit(143)));
          complete.close();
          complete = undefined;
        }
        marked = false;
        return Response.json({ id: "op_test_delete", machineId, type: "delete", state: "succeeded" }, { status: 202 });
      }
      return Response.json(detail);
    }
    if (method === "POST" && path.endsWith("/exec") && detail) {
      const { argv } = JSON.parse(String(init?.body));
      if (argv[2].includes("exec -a")) {
        marked = true;
        return sse(new ReadableStream({ start(controller) {
          complete = controller;
          controller.enqueue(Buffer.from(frame("stdout", { data: "42\n" })));
        } }));
      }
      if (argv[2].includes("ps -p")) {
        if (!marked) return sse(exit(3));
        if (argv.at(-1) === "stop" && problem !== "ignore stop") {
          marked = false;
          complete?.enqueue(Buffer.from(exit(143)));
          complete?.close();
          complete = undefined;
        }
        return sse(exit());
      }
      const present = detail.vault ? argv.at(-1) === "vault" || problem !== "missing secret" : problem === "leak";
      return sse(frame("stdout", { data: present ? "11\n" : "00\n" }) + exit());
    }
    return Response.json({ error: errorBody("not_found") }, { status: 404 });
  };
  return {
    options: { open: (run: string, comparison?: typeof secret) =>
      openSession({ apiKey, apiOrigin: "https://instabox.example.test", fetch }, run, comparison),
      signal: new AbortController().signal, log },
    starts, deleted, calls, place, expiry, log,
    mark: (value: boolean) => { marked = value; },
  };
}

const start: Point = ({ use }) => use(async session => { await session.start(MINUTE); });

it("enforces four starts and deletes each allocation before starting the next", async () => {
  const provider = fixture();
  await expect(runPoints(Array.from({ length: MAX_STARTS + 1 }, () => start), provider.options))
    .rejects.toThrow("Machine start limit reached");
  expect(provider.starts).toHaveLength(MAX_STARTS);
  expect(provider.deleted).toHaveLength(MAX_STARTS);
});

it("rejects a second allocation while the first still holds the slot", async () => {
  const provider = fixture();
  const overlapping: Point = ({ use }) => use(async session => {
    await session.start(MINUTE);
    await expect(use(async next => { await next.start(MINUTE); })).rejects.toThrow("holds the run slot");
  });
  await runPoints([overlapping], provider.options);
  expect(provider.starts).toHaveLength(1);
  expect(provider.deleted).toHaveLength(1);
});

it("stops after the first definite create refusal", async () => {
  const provider = fixture({ problem: "refuse" });
  await expect(runPoints([start, start], provider.options)).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
  expect(provider.starts).toHaveLength(1);
});

it.each(["time limit", "interrupt"])("starts cleanup while a create is open at %s", async cause => {
  vi.useFakeTimers();
  try {
    const provider = fixture({ problem: "open create" });
    const controller = new AbortController();
    const run = runPoints([start, start], { ...provider.options, signal: controller.signal, limitMs: 500 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    if (cause === "interrupt") controller.abort(new Error("test interruption"));
    await vi.advanceTimersByTimeAsync(500);
    expect(await run).toMatchObject({ message: expect.stringMatching(/limit reached|test interruption/) });
    expect(provider.starts).toHaveLength(1);
    expect(provider.deleted).toEqual([machineId]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["verified", "missing secret", "leak"] as const)("compares Vault and Secret delivery when %s", async outcome => {
  const provider = fixture({ problem: outcome === "verified" ? undefined : outcome });
  const result = runPoints([credentials(vault, secret)], provider.options);
  if (outcome === "verified") {
    await result;
    expect(provider.starts).toMatchObject([{ vault: false }, { vault: true, envSecrets: [secret.name] }]);
  } else {
    await expect(result).rejects.toThrow(outcome === "leak" ? "received a synthetic entry" : "not proven");
    expect(provider.log).not.toHaveBeenCalledWith("Secret: passed");
  }
  expect(provider.deleted).toHaveLength(2);
  expect(JSON.stringify(provider.log.mock.calls)).not.toContain(secret.value);
});

it.each([false, true])("checks process absence after stopping via RunFn (ignored: %s)", async ignored => {
  vi.useFakeTimers();
  try {
    const provider = fixture({ problem: ignored ? "ignore stop" : undefined });
    const result = runPoints([stoppedCommand], provider.options).catch(error => error);
    await vi.advanceTimersByTimeAsync(11_000);
    if (ignored) expect(await result).toMatchObject({ message: "The marked command remained in the process list." });
    else expect(await result).toBeUndefined();
    expect(provider.deleted).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("requires the process to survive the killed caller (survives: %s)", async survives => {
  vi.useFakeTimers();
  try {
    const provider = fixture();
    const launch = (_file: unknown, args: string[]) => {
      const run = args[1];
      const events = new EventEmitter();
      Object.assign(events, { kill: () => {
        provider.mark(survives);
        queueMicrotask(() => events.emit("exit", null, "SIGKILL"));
        return true;
      } });
      provider.place({ runfnLive: run, ...lifeLabels(180_000, MINUTE) }, false, MINUTE);
      provider.mark(true);
      queueMicrotask(() => {
        events.emit("message", { allocation: { id: machineId, leaseEnd: provider.expiry(), hardEnd: Date.now() + 180_000 } });
        events.emit("message", { pid: "42" });
      });
      return events;
    };
    const result = runPoints([killedCaller("test-entry", "test-file", launch as unknown as typeof fork)], provider.options)
      .catch(error => error);
    await vi.advanceTimersByTimeAsync(MINUTE + 10_000);
    if (survives) {
      expect(await result).toBeUndefined();
      expect(provider.log).toHaveBeenCalledWith(expect.stringContaining("command survived SIGKILL"));
      expect(provider.deleted).toHaveLength(0);
    } else {
      expect(await result).toMatchObject({ message: "The command did not survive the caller exit." });
      expect(provider.deleted).toHaveLength(1);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("fails immediately if a direct read still reports running at the hard end", async () => {
  const now = Date.now();
  const ctx = {
    signal: new AbortController().signal,
    detail: async () => ({ state: "running" }),
    list: async () => [],
  } satisfies Pick<PointSession, "signal" | "detail" | "list">;
  await expect(confirmLeaseGone(ctx, { id: machineId, leaseEnd: now, hardEnd: now })).rejects.toThrow("after its hard end");
});
