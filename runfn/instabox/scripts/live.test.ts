import { EventEmitter, once } from "node:events";
import { spawn, spawnSync, type fork } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { apiKey, createId, errorBody, exit, failure, frame, machineId, operation, sse } from "../src/__tests__/fixture.js";
import { callerChild, confirmLeaseGone, credentials, killedCaller, stoppedCommand } from "./points.js";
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

type Guest = (argv: string[]) => Response;
const bashTests = it.skipIf(process.platform !== "linux");

type Comparison = "settles" | "stays queued" | "cannot delete" | "status unavailable";

function fixture({ problem, guest, comparison, initialLeaseMs, endedPid }: {
  problem?: "refuse" | "open create" | "ignore stop";
  guest?: Guest;
  comparison?: Comparison;
  initialLeaseMs?: number;
  endedPid?: number;
} = {}) {
  let box: { metadata: Record<string, string>; vault: boolean; createdAt: number; deleteAt: number } | undefined;
  let queued: { metadata: Record<string, string>; acceptedAt: number } | undefined;
  let operationReads = 0;
  let marked = false;
  let processUnreadable = false;
  let complete: ReadableStreamDefaultController<Uint8Array> | undefined;
  const starts: Record<string, unknown>[] = [];
  const deleted: string[] = [];
  const calls: string[] = [];
  const inspected: (number | null)[] = [];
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
      if (comparison && body.vault) {
        queued = { metadata: body.metadata, acceptedAt: Date.now() };
        if (comparison === "status unavailable") place(body.metadata, true, MINUTE);
        return Response.json(operation("create", "queued"), { status: 202 });
      }
      place(body.metadata, body.vault, initialLeaseMs ?? body.deleteAfterSeconds * 1_000);
      if (problem === "open create") return new Promise<Response>((_, reject) => {
        const signal = init!.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return Response.json({ id: "op_test_create", machineId, type: "create", state: "succeeded" }, { status: 202 });
    }
    if (path === "/v1/operations/" + createId && queued) {
      if (comparison === "status unavailable") return failure(503, "host_unavailable");
      await delay(++operationReads === 1 ? MINUTE : 250, undefined, { signal: init?.signal ?? undefined });
      if (comparison === "stays queued" || Date.now() < queued.acceptedAt + 1_000) {
        return Response.json(operation("create", "running"));
      }
      if (!box) place(queued.metadata, true, MINUTE);
      return Response.json(operation("create", "succeeded"));
    }
    const detail = box && {
      ...box, id: machineId, state: "running", createdAt: new Date(box.createdAt).toISOString(),
      deleteAt: new Date(box.deleteAt).toISOString(),
    };
    if (path === "/v1/machines") return Response.json({ machines: detail ? [detail] : [], nextCursor: null });
    if (path === "/v1/machines/" + machineId) {
      if (!detail) return failure(404, "not_found");
      if (method === "DELETE") {
        if (comparison === "cannot delete") return failure(503, "host_unavailable");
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
      if (method === "PATCH") {
        const { deleteAfterSeconds } = JSON.parse(String(init?.body));
        box!.deleteAt = Date.now() + deleteAfterSeconds * 1_000;
        detail.deleteAt = new Date(box!.deleteAt).toISOString();
      }
      return Response.json(detail);
    }
    if (method === "POST" && path.endsWith("/exec") && detail) {
      const { argv } = JSON.parse(String(init?.body));
      if (guest) return guest(argv);
      if (argv[2].includes("exec -a")) {
        marked = true;
        return sse(new ReadableStream({ start(controller) {
          complete = controller;
          controller.enqueue(Buffer.from(frame("stdout", { data: "42\n" })));
        } }));
      }
      if (argv[2].includes("ps -p")) {
        if (processUnreadable || (!marked && endedPid !== undefined)) {
          const [program, flag, script, name, , ...args] = argv;
          const lookup = processUnreadable ? "ps() { return 1; }\n" + script : script;
          const result = spawnSync(program,
            [flag, lookup, name, String(endedPid ?? process.pid), ...args],
            { env: { PATH: "/usr/bin:/bin" }, timeout: 5_000 });
          if (result.error) throw result.error;
          inspected.push(result.status);
          return sse(exit(result.status ?? 1));
        }
        if (!marked) return sse(exit(3));
        if (argv.at(-1) === "stop" && problem !== "ignore stop") {
          marked = false;
          complete?.enqueue(Buffer.from(exit(143)));
          complete?.close();
          complete = undefined;
        }
        return sse(exit());
      }
    }
    return Response.json({ error: errorBody("not_found") }, { status: 404 });
  };
  const connection = { apiKey, apiOrigin: "https://instabox.example.test", fetch };
  return {
    connection,
    options: { open: (run: string, comparison?: typeof secret) => openSession(connection, run, comparison),
      signal: new AbortController().signal, log },
    starts, deleted, calls, inspected, place, expiry, log,
    finishCaller(outcome: "ended" | "survived" | "unreadable" | "ended with failed ps") {
      marked = outcome === "survived";
      processUnreadable = outcome === "unreadable" || outcome === "ended with failed ps";
      complete?.enqueue(Buffer.from(exit(137)));
      complete?.close();
      complete = undefined;
    },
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
    await vi.advanceTimersByTimeAsync(750);
    expect(await run).toMatchObject({ message: expect.stringMatching(/limit reached|test interruption/) });
    expect(provider.starts).toHaveLength(1);
    expect(provider.deleted).toEqual([machineId]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["settles", "stays queued", "cannot delete"] as const)("handles an interrupted comparison create that %s", async comparison => {
  vi.useFakeTimers();
  try {
    const acceptedAt = Date.now();
    const provider = fixture({ comparison });
    const controller = new AbortController();
    const point: Point = ({ use }) => use(async session => { await session.start(MINUTE); }, secret);
    const result = runPoints([point], { ...provider.options, signal: controller.signal }).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    controller.abort(new Error("test interruption"));
    await vi.advanceTimersByTimeAsync(46_000);
    const outcome = await result;
    expect(provider.starts).toHaveLength(1);
    if (comparison === "settles") {
      expect(outcome).toMatchObject({ message: "test interruption" });
      expect(provider.deleted).toEqual([machineId]);
      expect(provider.expiry()).toBe(0);
    } else {
      const deadline = comparison === "cannot delete" ? provider.expiry() : acceptedAt + MINUTE;
      expect(outcome).toMatchObject({ message: expect.stringContaining("cleanup could not be confirmed") });
      expect(outcome.message).toContain(machineId);
      expect(outcome.message).toContain(new Date(deadline).toISOString());
      expect(provider.deleted).toEqual([]);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("deletes a visible comparison machine even when the create status stays unavailable", async () => {
  vi.useFakeTimers();
  try {
    const provider = fixture({ comparison: "status unavailable" });
    const deleteAt = new Date(Date.now() + MINUTE).toISOString();
    const point: Point = ({ use }) => use(async session => { await session.start(MINUTE); }, secret);
    const result = runPoints([point], provider.options).catch(error => error);
    await vi.advanceTimersByTimeAsync(46_000);
    expect(provider.deleted).toEqual([machineId]);
    expect(await result).toMatchObject({
      message: "Machine cleanup could not be confirmed. Comparison machine " + machineId + ". Scheduled automatic deletion: " + deleteAt + ".",
    });
    expect(provider.expiry()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

// The macOS system Bash 3.2 lacks the guest's Bash features. Linux runs the real commands.
bashTests.for([
  "verified", "missing secret", "environment only", "leak",
  "unreadable file", "unreadable folder", "grep failure", "unreadable home file", "head failure",
] as const)(
  "compares Vault and Secret delivery in Bash when %s", async (outcome, { skip }) => {
    const homeFailure = outcome === "unreadable home file" || outcome === "head failure";
    const inconclusive = homeFailure || ["unreadable file", "unreadable folder", "grep failure"].includes(outcome);
    const dir = mkdtempSync(join(tmpdir(), "runfn-probe-"));
    const identity = outcome === "unreadable home file" && process.getuid?.() === 0 ? { uid: 65534, gid: 65534 } : {};
    try {
      const folder = join(dir, "secrets");
      const path = join(folder, "env");
      let firstProbe: { status: number | null; stdout: string; stderr: string } | undefined;
      const provider = fixture({ guest(argv) {
        const [program, , script, ...args] = argv;
        const comparison = provider.starts.at(-1)?.vault === true;
        const env = { HOME: dir, PATH: dir + ":/usr/bin:/bin",
          ...(comparison && { [vault.name]: vault.value, ...((inconclusive || outcome === "environment only") && { [secret.name]: secret.value }) }) };
        const result = spawnSync(program, ["-c", script.replaceAll("/run/instabox/secrets/env", path), ...args],
          { ...identity, env, encoding: "utf8", timeout: 5_000 });
        if (result.error) throw result.error;
        firstProbe ??= result;
        if (!homeFailure) expect(result.stderr).toBe("");
        return sse(frame("stdout", { data: result.stdout }) + exit(result.status ?? 1));
      } });
      mkdirSync(folder);
      if (identity.uid !== undefined) chmodSync(dir, 0o755);
      if (homeFailure) writeFileSync(join(dir, vault.name), vault.value, { mode: outcome === "head failure" ? 0o600 : 0 });
      if (outcome === "head failure") {
        writeFileSync(join(dir, "head"), "#!/bin/sh\nprintf '%s' test-partial-read\nexit 1\n", { mode: 0o700 });
      }
      if (outcome === "leak") writeFileSync(path, secret.name + "=" + secret.value + "\n");
      if (outcome === "unreadable file") writeFileSync(path, "", { mode: 0 });
      if (outcome === "unreadable folder") chmodSync(folder, 0);
      if (outcome === "unreadable file" || outcome === "unreadable folder") {
        const target = outcome === "unreadable file" ? path : folder;
        const access = spawnSync("bash", ["-c", '[[ -r "$1" && ( -f "$1" || -x "$1" ) ]]', "test", target], { timeout: 5_000 });
        if (access.error) throw access.error;
        skip(access.status === 0, "Bash can access mode 000 as this runner user.");
      }
      if (outcome === "grep failure") {
        writeFileSync(path, "");
        writeFileSync(join(dir, "grep"), "#!/bin/sh\nexit 2\n", { mode: 0o700 });
      }
      const point: Point = runner => credentials(vault, secret)({
        ...runner,
        use: (perform, comparison) => {
          if (comparison && !inconclusive && outcome !== "missing secret" && outcome !== "environment only") writeFileSync(path, "export " + secret.name + "='" + secret.value + "'\n");
          return runner.use(perform, comparison);
        },
      });
      const result = runPoints([point], provider.options);
      if (homeFailure) {
        await result.catch(() => {});
        expect(firstProbe).toMatchObject({ status: 4, stdout: "", stderr: "" });
      }
      if (outcome === "verified") {
        await result;
        expect(provider.starts).toMatchObject([{ vault: false }, { vault: true, envSecrets: [secret.name] }]);
        expect(provider.log).toHaveBeenCalledWith("Secret: passed");
      } else {
        const message = outcome === "leak" ? "received a synthetic entry" : inconclusive ? "probe failed" : "not proven";
        await expect(result).rejects.toThrow(message);
        expect(provider.log).not.toHaveBeenCalledWith("Secret: passed");
      }
      expect(provider.deleted).toHaveLength(inconclusive ? 1 : 2);
      expect(JSON.stringify(provider.log.mock.calls)).not.toContain(secret.value);
    } finally {
      chmodSync(join(dir, "secrets"), 0o700);
      rmSync(dir, { recursive: true });
    }
  });

bashTests("stops the actual marked Bash process after checking it through RunFn", async () => {
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown> | undefined;
  const provider = fixture({ guest([program, ...args]) {
    if (args[1].includes("exec -a")) {
      const process = child = spawn(program, args, { stdio: ["ignore", "pipe", "ignore"] });
      closed = once(process, "close");
      let cancelled = false;
      return sse(new ReadableStream({
        start(controller) {
          process.stdout.on("data", chunk => {
            if (!cancelled) controller.enqueue(Buffer.from(frame("stdout", { data: chunk.toString() })));
          });
          process.once("close", (code, signal) => {
            if (cancelled) return;
            controller.enqueue(Buffer.from(exit(signal === "SIGTERM" ? 143 : code ?? 1)));
            controller.close();
          });
        },
        cancel() { cancelled = true; },
      }));
    }
    const process = spawnSync(program, args, { timeout: 5_000 });
    return sse(exit(process.status ?? 1));
  } });
  const timeout = AbortSignal.timeout(4_000);
  try {
    await runPoints([stoppedCommand], { ...provider.options, signal: timeout });
    expect(child?.signalCode).toBe("SIGTERM");
    expect(provider.calls.some(call => call.startsWith("PATCH "))).toBe(false);
  } finally {
    child?.kill("SIGTERM");
    await closed;
  }
}, 8_000);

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

it("reports the allocation before refusing a short caller lease", async () => {
  const initialLeaseMs = 10_000;
  const provider = fixture({ initialLeaseMs });
  const send = vi.fn();
  await expect(callerChild(provider.connection, "test-run", { send }))
    .rejects.toThrow("The caller lease is too short for the process check.");
  expect(send).toHaveBeenCalledExactlyOnceWith({
    allocation: { id: machineId, leaseEnd: provider.expiry(), hardEnd: provider.expiry() - initialLeaseMs + 3 * MINUTE },
  });
  expect(provider.calls.some(call => call.endsWith("/exec"))).toBe(false);
});

it.each([
  ["ended", "command ended with its caller"],
  ["survived", "command survived SIGKILL"],
  ["unreadable", undefined],
  ["ended with failed ps", "command ended with its caller"],
] as const)("checks lease expiry when the process status after SIGKILL is %s", async (outcome, message) => {
  vi.useFakeTimers();
  try {
    let endedPid: number | undefined;
    if (outcome === "ended" || outcome === "ended with failed ps") {
      const child = spawnSync("true", [], { timeout: 5_000 });
      expect(child.status).toBe(0);
      endedPid = child.pid;
    }
    if (outcome === "ended") {
      const version = spawnSync("bash", ["-c", 'printf "%s" "$BASH_VERSION"'],
        { env: { PATH: "/usr/bin:/bin" }, encoding: "utf8", timeout: 5_000 });
      expect(version.status).toBe(0);
      console.info("Guest Bash version " + version.stdout);
    }
    const provider = fixture({ endedPid });
    let childRun: Promise<void> | undefined;
    const launch = (_file: unknown, args: string[]) => {
      const run = args[1];
      const events = new EventEmitter();
      let exited = false;
      const fetch: typeof globalThis.fetch = (...input) => exited
        ? Promise.reject(new DOMException("Test caller exited.", "AbortError")) : provider.connection.fetch(...input);
      Object.assign(events, { kill: () => {
        exited = true;
        provider.finishCaller(outcome);
        queueMicrotask(() => events.emit("exit", null, "SIGKILL"));
        return true;
      } });
      queueMicrotask(() => {
        childRun = callerChild({ ...provider.connection, fetch }, run, {
          send: message => events.emit("message", message),
        }).catch(error => { events.emit("error", error); });
      });
      return events;
    };
    const result = runPoints([killedCaller("test-entry", "test-file", launch as unknown as typeof fork)], provider.options)
      .catch(error => error);
    await vi.advanceTimersByTimeAsync(MINUTE + 10_000);
    expect(provider.calls.filter(call => call.startsWith("PATCH "))).toEqual([]);
    await childRun;
    if (outcome !== "survived") expect(provider.inspected).toEqual([message ? 3 : 4]);
    if (message) {
      expect(await result).toBeUndefined();
      expect(provider.log).toHaveBeenCalledWith(`Killed caller: ${message}.`);
      expect(provider.log).toHaveBeenCalledWith("Killed caller: machine deletion confirmed after lease expiry.");
      expect(provider.deleted).toHaveLength(0);
    } else {
      expect(await result).toMatchObject({ message: "The process query failed." });
      expect(provider.log).not.toHaveBeenCalledWith(expect.stringContaining("Killed caller:"));
      expect(provider.deleted).toHaveLength(1);
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["disappears after 20 seconds", undefined],
  ["recovers from a failed list read", undefined],
  ["stays listed", "The machine was still listed at the end of the check."],
  ["never gets a readable list", "The machine list could not be read."],
] as const)("checks lease deletion when the machine %s", async (outcome, message) => {
  vi.useFakeTimers();
  try {
    const leaseEnd = Date.now() + MINUTE;
    const deletionPending = () => outcome === "disappears after 20 seconds" && Date.now() < leaseEnd + 20_000;
    let listReads = 0;
    const ctx = {
      run: "test-run",
      signal: new AbortController().signal,
      detail: async () => {
        if (Date.now() < leaseEnd) {
          return { state: "running", metadata: { runfnLive: "test-run" }, deleteAt: new Date(leaseEnd).toISOString() };
        }
        return deletionPending() ? { state: "deleting" } : null;
      },
      list: async () => {
        listReads++;
        if (outcome === "never gets a readable list" || (outcome === "recovers from a failed list read" && listReads === 1)) {
          throw new Error("Test list read failed.");
        }
        return outcome === "stays listed" || deletionPending()
          ? [{ id: machineId, metadata: { runfnLive: "test-run" }, expiresAt: leaseEnd }] : [];
      },
    } satisfies Pick<PointSession, "run" | "signal" | "detail" | "list">;
    const result = confirmLeaseGone(ctx, { id: machineId, leaseEnd, hardEnd: leaseEnd + 2 * MINUTE }).catch(error => error);
    await vi.advanceTimersByTimeAsync(MINUTE + (message ? 45_000 : 20_000));
    expect(listReads).toBeGreaterThan(1);
    if (message) expect(await result).toMatchObject({ message: expect.stringContaining(message) });
    else expect(await result).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("fails immediately if a direct read still reports running at the hard end", async () => {
  const now = Date.now();
  const ctx = {
    run: "test-run",
    signal: new AbortController().signal,
    detail: async () => ({ state: "running" }),
    list: async () => [],
  } satisfies Pick<PointSession, "run" | "signal" | "detail" | "list">;
  await expect(confirmLeaseGone(ctx, { id: machineId, leaseEnd: now, hardEnd: now })).rejects.toThrow("after its hard end");
});

it("stops a late machine when its caller exited before reporting it", async () => {
  vi.useFakeTimers();
  try {
    const provider = fixture();
    const launch = (_file: unknown, args: string[]) => {
      const events = new EventEmitter();
      queueMicrotask(() => events.emit("exit", 1, null));
      setTimeout(() => provider.place({ runfnLive: args[1] }, false, MINUTE), 1_000);
      return Object.assign(events, { kill: () => false });
    };
    const result = runPoints([killedCaller("test-entry", "test-file", launch as unknown as typeof fork)], provider.options)
      .catch(error => error);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await result).toMatchObject({ message: "The caller exited before the process check." });
    expect(provider.deleted).toEqual([machineId]);
    expect(provider.expiry()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("fails when the machine disappears before the lease ends", async () => {
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const ctx = {
      run: "test-run",
      signal: new AbortController().signal,
      detail: async () => null,
      list: async () => [],
    };
    const run = confirmLeaseGone(ctx, { id: machineId, leaseEnd: now + MINUTE, hardEnd: now + 180_000 }).catch(error => error);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await run).toMatchObject({ message: expect.stringContaining("shortly before") });
  } finally {
    vi.useRealTimers();
  }
});
