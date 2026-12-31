import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { runfn, RunFnError, type ExecOptions, type RunFnAdapter } from "../index.js";
import { checkedStringMap, secretMatcher } from "../secrets.js";
import { createInMemoryAdapter, runAdapterSuite, type InMemoryAdapterScripts } from "../testing.js";

const provider = "memory";
const apiKey = "example-api-key/??!";
const maxLifeMs = 60_000;
const options = { provider, maxLifeMs, metadata: { owner: "test-owner" } };

function setup(adapter = createInMemoryAdapter()) {
  return { ...runfn({ providers: [adapter] }), adapter };
}

describe("machine lifecycle", () => {
  it("rejects detached upload bytes before dispatching to the provider", async () => {
    const memory = createInMemoryAdapter();
    const upload = vi.fn(async () => {});
    const { machines } = setup({ ...memory, upload, capabilities: { ...memory.capabilities, upload: true } });
    const machine = await machines.create(options);
    const bytes = new Uint8Array(1);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    try {
      await expect(machine.files.write("test-file", bytes)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(upload).not.toHaveBeenCalled();
    } finally {
      await machine.stop();
    }
  });

  it("drops a lease already lapsed on attach so the next verified lease can be used", async () => {
    const memory = createInMemoryAdapter();
    const info = await memory.create({ maxLifeMs: 15_000, leaseMs: 6_000, idempotencyKey: "test-reattach" });
    const get = vi.fn(memory.get.bind(memory)).mockResolvedValueOnce({ ...info, leaseExpiresAt: Date.now() - 1 });
    const exec = vi.fn(async () => ({ exitCode: 0 }));
    const { machines } = setup({ ...memory, get, exec, capabilities: { ...memory.capabilities, exec: true } });
    const ref = { provider, id: info.id };
    try {
      const lapsed = await machines.attach(ref);
      await expect(lapsed.exec("test-command", { timeoutMs: 100 }))
        .rejects.toMatchObject({ code: "MACHINE_LOST", mayHaveRun: false });
      const renewed = await machines.attach(ref);
      await expect(renewed.exec("test-command", { timeoutMs: 100 })).resolves.toMatchObject({ reason: "exited" });
      expect(exec).toHaveBeenCalledOnce();
    } finally {
      await machines.stop(ref);
    }
  });

  it.each(["attach", "create"] as const)("uses the newer verified lease after %s for a running machine", async (method) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter();
      const adapter: RunFnAdapter = {
        ...memory,
        capabilities: { ...memory.capabilities, exec: true },
        exec: async () => ({ exitCode: 0 }),
        async renew() { throw new Error("test renewal unavailable"); },
      };
      const { machines } = setup(adapter);
      const request = { provider, maxLifeMs: 15_000, leaseMs: 6_000, operationId: "test-lease-refresh" };
      const first = await machines.create(request);
      await vi.advanceTimersByTimeAsync(4_000);
      const newerEnd = await memory.renew!(first.id, Date.now() + 6_000);
      const attached = method === "attach" ? await machines.attach(first) : await machines.create(request);
      expect(attached.leaseExpiresAt).toBe(newerEnd);
      expect(first.leaseExpiresAt).toBe(newerEnd);
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(attached.exec("test-command", { timeoutMs: 100 })).resolves.toMatchObject({ reason: "exited" });
      await first.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a create reply that predates a completed pause and resume", async () => {
    let release!: () => void;
    let observed!: () => void;
    const read = new Promise<void>(resolve => { observed = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    let delayReplay = false;
    const memory = createInMemoryAdapter({ optionalFeatures: true, scripts: { async create(_request, next) {
      const info = next();
      if (delayReplay) { delayReplay = false; observed(); await waiting; }
      return info;
    } } });
    const { machines } = setup(memory);
    const request = { ...options, leaseMs: 6_000, operationId: "test-replay-across-pause" };
    const first = await machines.create(request);
    try {
      const older = await memory.renew!(first.id, first.leaseExpiresAt! + 5_000);
      delayReplay = true;
      const pending = machines.create(request);
      await read;
      await first.pause!();
      await first.resume!();
      const confirmed = first.leaseExpiresAt!;
      expect(confirmed).toBeLessThan(older);
      release();
      await expect(pending).resolves.toMatchObject({ state: "running", leaseExpiresAt: confirmed });
      const latest = await memory.renew!(first.id, older + 1_000);
      await expect(machines.create(request)).resolves.toMatchObject({ leaseExpiresAt: latest });
    } finally {
      release();
      await first.stop();
    }
  });

  it.each(["longer", "shorter"] as const)("reports a %s external lease when attaching to a machine that is paused again", async (direction) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const { machines } = setup(memory);
    const machine = await machines.create({ ...options, leaseMs: 6_000 });
    try {
      await machine.pause!();
      await memory.resume!(machine.id, machine.expiresAt);
      const longer = await memory.renew!(machine.id, machine.leaseExpiresAt! + 5_000);
      await memory.pause!(machine.id, machine.expiresAt);
      if (direction === "shorter") {
        await machines.attach(machine);
        const running = await memory.resume!(machine.id, machine.expiresAt);
        expect(running.leaseExpiresAt).toBeLessThan(longer);
        await memory.pause!(machine.id, machine.expiresAt);
      }
      const confirmed = await memory.get(machine.id);
      const attached = await machines.attach(machine);
      expect(attached.state).toBe("paused");
      expect(attached.leaseExpiresAt).toBe(confirmed!.leaseExpiresAt);
    } finally {
      await machine.stop();
    }
  });

  it.each([
    { first: "create", phase: "running" },
    { first: "create", phase: "paused" },
    { first: "attach", phase: "paused" },
  ] as const)("ignores a late $first lease after a newer observation while $phase", async ({ first, phase }) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const create = vi.fn(memory.create);
    const get = vi.fn(memory.get);
    const { machines } = setup({ ...memory, create, get });
    const request = { ...options, leaseMs: 6_000, operationId: "test-crossed-lease-observations" };
    const machine = await machines.create(request);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      if (first === "create") await memory.renew!(machine.id, machine.leaseExpiresAt! + 5_000);
      if (phase === "paused") await machine.pause();
      const older = (await memory.get(machine.id))!;
      const delayed = async () => { await gate; return older; };
      if (first === "create") create.mockImplementationOnce(delayed);
      else get.mockImplementationOnce(delayed);
      const late = first === "create" ? machines.create(request) : machines.attach(machine);

      if (phase === "paused") await memory.resume!(machine.id, machine.expiresAt);
      if (first === "create" && phase === "running") {
        await memory.pause!(machine.id, machine.expiresAt);
        await memory.resume!(machine.id, machine.expiresAt);
      }
      if (first === "attach") await memory.renew!(machine.id, older.leaseExpiresAt! + 5_000);
      if (phase === "paused") await memory.pause!(machine.id, machine.expiresAt);
      const newer = (await memory.get(machine.id))!;
      expect(newer.leaseExpiresAt).not.toBe(older.leaseExpiresAt);
      const accepted = first === "create" ? await machines.attach(machine) : await machines.create(request);
      expect(accepted.leaseExpiresAt).toBe(newer.leaseExpiresAt);
      release();
      await expect(late).resolves.toMatchObject({ state: phase, leaseExpiresAt: newer.leaseExpiresAt });
      expect(accepted.leaseExpiresAt).toBe(newer.leaseExpiresAt);
    } finally {
      release();
      await machine.stop();
    }
  });

  it("keeps an in-flight command on the refreshed lease when an older renewal replies late", async () => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter();
      let completeRenewal!: (deadline: number) => void;
      const renew = vi.fn(() => new Promise<number>((resolve) => { completeRenewal = resolve; }));
      let commandSignal!: AbortSignal;
      const { machines } = setup({
        ...memory,
        capabilities: { ...memory.capabilities, exec: true },
        renew,
        exec: async (_id, { signal }) => {
          commandSignal = signal;
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: 0 }), { once: true }));
        },
      });
      const first = await machines.create({ provider, maxLifeMs: 15_000, leaseMs: 6_000 });
      const command = first.exec("test-command", { timeoutMs: 10_000 });
      void command.catch(() => {});
      await vi.advanceTimersByTimeAsync(4_000);
      expect(renew).toHaveBeenCalledOnce();
      await memory.renew!(first.id, Date.now() + 5_000);
      await machines.attach(first);
      completeRenewal(first.leaseExpiresAt!);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(commandSignal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(commandSignal.aborted).toBe(true);
      await expect(command).rejects.toMatchObject({ code: "MACHINE_LOST", mayHaveRun: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the confirmed lease before dispatch and when registering an in-flight forward", async () => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      const download = vi.fn(async () => new ReadableStream<Uint8Array>());
      const createSnapshot = vi.fn(memory.createSnapshot!);
      const close = vi.fn(async () => {});
      let open!: () => void;
      const opening = new Promise<void>((resolve) => { open = resolve; });
      const { machines } = setup({
        ...memory,
        capabilities: { ...memory.capabilities, download: true, privateForward: true },
        download,
        createSnapshot,
        async forward() {
          await opening;
          return { host: "127.0.0.1", port: 8080, closed: new Promise<void>(() => {}), close };
        },
      });
      const machine = await machines.create({ provider, maxLifeMs: 15_000, leaseMs: 6_000 });
      const forward = machine.ports.forward({ port: 8080 });
      void forward.catch(() => {});
      vi.setSystemTime(machine.leaseExpiresAt!);
      open();
      await expect(machine.files.read("test-file")).rejects.toMatchObject({ code: "MACHINE_LOST" });
      await expect(machine.snapshots.create({ name: "test-snapshot" })).rejects.toMatchObject({ code: "MACHINE_LOST" });
      await expect(forward).rejects.toMatchObject({ code: "MACHINE_LOST" });
      expect(download).not.toHaveBeenCalled();
      expect(createSnapshot).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["extend", "pause", "resume"] as const)("rejects changes while %s is pending", async (method) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const adapter = {
      ...memory,
      extend: vi.fn(async (...args: Parameters<NonNullable<RunFnAdapter["extend"]>>) => {
        if (method === "extend") await gate;
        return memory.extend!(...args);
      }),
      pause: vi.fn(async (id: string, deadline: number) => {
        if (method === "pause") await gate;
        return memory.pause!(id, deadline);
      }),
      resume: vi.fn(async (id: string, deadline: number) => {
        if (method === "resume") await gate;
        return memory.resume!(id, deadline);
      }),
    };
    const { machines } = setup(adapter);
    const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 5000 });
    if (method === "resume") await machine.pause();
    const handle = await machines.attach(machine);
    const extend = () => handle.extend!({ operationId: "test-extension", maxLifeMs: 10_000 });
    const changes = { extend, pause: handle.pause, resume: handle.resume };
    const pending = changes[method]();
    try {
      const competing = Promise.all(Object.values(changes).map(compete => compete().catch((error: unknown) => error)));
      expect(await Promise.race([competing, setImmediate("still waiting")])).toMatchObject([
        { code: "PROVIDER_BUSY" }, { code: "PROVIDER_BUSY" }, { code: "PROVIDER_BUSY" },
      ]);
      expect(adapter[method]).toHaveBeenCalledOnce();
    } finally {
      finish();
      await pending;
      await machine.stop();
    }
  });

  it("keeps extensions monotonic and replays an older operation after its deadline", async () => {
    vi.useFakeTimers();
    try {
      const { machines } = setup();
      const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
      const first = { operationId: "test-first-extension", maxLifeMs: 2000 };
      const earlier = await machine.extend!(first);
      const later = await machine.extend!({ operationId: "test-second-extension", maxLifeMs: 3000 });
      await expect(machine.extend!({ operationId: "test-short-extension", maxLifeMs: 100 })).resolves.toBe(later);
      await vi.advanceTimersByTimeAsync(earlier - Date.now() + 1);
      await expect(machine.extend!(first)).resolves.toBe(later);
      expect(machine.expiresAt).toBe(later);
      await machine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["confirmed", "before timer", "unconfirmed", "stopped"])("handles a pending extension at expiry (%s)", async (ending) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter();
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const close = vi.fn(async () => {});
      const { machines } = setup({
        ...memory,
        capabilities: { ...memory.capabilities, exec: true, privateForward: true },
        exec: async () => ({ exitCode: 0 }),
        forward: async () => ({ host: "127.0.0.1", port: 8080, close, closed: new Promise<void>(() => {}) }),
        async extend(id, request) {
          const confirmed = await memory.extend!(id, request);
          await gate;
          return ending === "unconfirmed" ? NaN : confirmed;
        },
      });
      const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
      await machine.ports.forward({ port: 8080 });
      const pending = machine.extend!({ operationId: "test-extension", maxLifeMs: 5000 });
      const outcome = pending.catch((error: unknown) => error);
      const exec = (target = machine) => target.exec("test-command", { timeoutMs: 100 });
      if (ending === "before timer") {
        await vi.advanceTimersByTimeAsync(0);
        vi.setSystemTime(machine.expiresAt);
      } else {
        await vi.advanceTimersByTimeAsync(1000);
        expect(close).toHaveBeenCalledOnce();
      }
      await expect(exec()).rejects.toMatchObject({ code: "MACHINE_LOST" });
      if (ending === "stopped") {
        const stop = machine.stop();
        await vi.advanceTimersByTimeAsync(1000);
        await stop;
      }
      finish();
      if (ending === "confirmed" || ending === "before timer") {
        expect(await outcome).toBe(machine.expiresAt);
        expect(close).toHaveBeenCalledOnce();
        await expect(exec()).resolves.toMatchObject({ reason: "exited" });
        await machine.stop();
      } else {
        await expect(outcome).resolves.toMatchObject({ code: ending === "stopped" ? "MACHINE_LOST" : "RESULT_UNKNOWN" });
        await expect(exec()).rejects.toMatchObject({ code: "MACHINE_LOST" });
        if (ending === "unconfirmed") {
          await expect(outcome).resolves.toMatchObject({
            mayHaveRun: true, operationId: "test-extension", message: "The RunFn operation result is unknown.",
          });
          const fresh = await machines.attach(machine);
          await expect(exec(fresh)).resolves.toMatchObject({ reason: "exited" });
          await fresh.stop();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the extension operation ID again before dispatch", async () => {
    const secrets: string[] = [];
    const memory = createInMemoryAdapter({ secrets });
    const extend = vi.fn(memory.extend!);
    const { machines } = setup({ ...memory, extend });
    const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
    try {
      const operationId = "test-rotated-extension-value";
      const pending = machine.extend!({ operationId, maxLifeMs: 5000 });
      secrets.push(operationId);
      await expect(pending).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(extend).not.toHaveBeenCalled();
    } finally {
      await machine.stop();
    }
  });

  it.each(["pause", "resume"] as const)("stops even when %s is still awaiting a reply", async (method) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const { machines } = setup({
        ...memory,
        async [method](id: string, deadline: number) {
          const reply = await memory[method]!(id, deadline);
          await gate;
          return reply;
        },
      });
      const machine = await machines.create(options);
      if (method === "resume") await machine.pause();
      const outcome = machine[method]().catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      const stop = machine.stop();
      try {
        await vi.advanceTimersByTimeAsync(1000);
        expect(await Promise.race([stop.then(() => "stopped"), setImmediate("still waiting")])).toBe("stopped");
        expect(await memory.get(machine.id)).toBeNull();
      } finally {
        finish();
        await stop;
      }
      await expect(outcome).resolves.toMatchObject({ code: "MACHINE_LOST" });
      await expect(machine.resume()).rejects.toMatchObject({ code: "MACHINE_LOST" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the last confirmed lease on existing handles through renew, pause and resume", async () => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      const { machines } = setup(memory);
      const machine = await machines.create({ ...options, leaseMs: 6000 });
      const first = machine.leaseExpiresAt!;
      const attached = await machines.attach(machine);
      await vi.advanceTimersByTimeAsync(2000);
      const renewed = (await memory.get(machine.id))!.leaseExpiresAt!;
      expect(renewed).toBeGreaterThan(first);
      expect(machine.leaseExpiresAt).toBe(renewed);
      expect(attached.leaseExpiresAt).toBe(renewed);
      await machine.pause();
      await vi.advanceTimersByTimeAsync(2000);
      expect(machine.leaseExpiresAt).toBe(renewed);
      await machine.resume();
      expect(machine.leaseExpiresAt).toBe((await memory.get(machine.id))!.leaseExpiresAt);
      expect(machine.leaseExpiresAt).toBeGreaterThan(renewed);
      await machine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["paused", "lease", "deadline"] as const)("reconciles a stale attach after a completed change (%s)", async (field) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      const get = vi.fn(memory.get);
      const { machines } = setup({ ...memory, get });
      const persistent = field === "deadline";
      const machine = await machines.create({ ...options, ...(persistent ? { lifetime: "persistent" } : { leaseMs: 6000 }) });
      const observed = (await memory.get(machine.id))!;
      let finish!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      get.mockImplementationOnce(async () => {
        await gate;
        return { ...observed, ...(field === "lease" && { leaseExpiresAt: observed.expiresAt }),
          ...(field === "deadline" && { expiresAt: observed.expiresAt + 5000 }) };
      });
      const attaching = machines.attach(machine);
      await machine.pause();
      if (field === "lease") await machine.resume();
      const confirmed = (await memory.get(machine.id))!;
      finish();
      const attached = await attaching;
      expect(attached.state).toBe(confirmed.state);
      if (field === "lease") {
        expect(attached.leaseExpiresAt).toBe(confirmed.leaseExpiresAt);
        await vi.advanceTimersByTimeAsync(2000);
        expect((await memory.get(machine.id))!.leaseExpiresAt).toBeGreaterThan(confirmed.leaseExpiresAt!);
      }
      if (field === "deadline") expect(machine.expiresAt).toBe(observed.expiresAt + 5000);
      await machine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["pause", "resume"] as const)("keeps a different client's confirmed deadline during %s", async (method) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      const { machines } = setup(memory);
      const remote = setup(memory).machines;
      const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
      const other = await remote.attach(machine);
      const later = await other.extend!({ operationId: "test-remote-extension", maxLifeMs: 5000 });
      if (method === "resume") {
        // The other client applies pause, but the first client sees its earlier deadline.
        await machine.pause();
        const peek = vi.spyOn(memory, "get");
        const paused = (await memory.get(machine.id))!;
        peek.mockResolvedValueOnce({ ...paused, expiresAt: later - 1000 });
        const newClient = setup(memory).machines;
        const old = await newClient.attach(machine);
        await old.resume();
        expect(old.expiresAt).toBe(later);
      } else {
        await machine.pause();
        expect(machine.expiresAt).toBe(later);
      }
      expect((await memory.get(machine.id))?.expiresAt).toBe(later);
      await machine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["create", "attach"] as const)("enforces the fixed end without lease fields on %s", async (method) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true, scripts: {
      create(_input, next) {
        const { leaseMs: _duration, leaseExpiresAt: _lease, ...fixed } = next();
        return fixed;
      },
      get(_id, next) {
        const { leaseMs: _duration, leaseExpiresAt: _lease, ...fixed } = next()!;
        return fixed;
      },
    } });
    const stop = vi.fn(memory.stop);
    const { machines } = setup({
      ...memory, stop, pause: async (id, deadline) => ({ id, state: "paused", expiresAt: deadline + 1000 }),
    });
    const machine = method === "create" ? await machines.create(options) : await machines.attach({
      provider, id: (await memory.create({ maxLifeMs, leaseMs: maxLifeMs, idempotencyKey: "test-fixed-end" })).id,
    });
    await expect(machine.pause()).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(stop).toHaveBeenCalledOnce();
    expect(machine.extend).toBeUndefined();
  });

  it("offers extend only on the requested or explicitly advertised lifetime", async () => {
    const memory = createInMemoryAdapter({ scripts: {
      create(_input, next) {
        return Object.assign({}, next(), { persistent: undefined });
      },
    } });
    const { machines } = setup(memory);
    const persistent = await machines.create({ ...options, lifetime: "persistent" });
    const fixed = await machines.create(options);
    try {
      const client = setup(memory).machines;
      expect(persistent.extend).toBeTypeOf("function");
      expect((await client.attach(persistent)).extend).toBeTypeOf("function");
      expect((await client.attach(fixed)).extend).toBeUndefined();
      expect(fixed.extend).toBeUndefined();
    } finally {
      await Promise.all([persistent.stop(), fixed.stop()]);
    }
  });

  it.each([false, true])("uses the requested lifetime when an attach completes before the create reply (pause: %s)", async (pause) => {
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const memory = createInMemoryAdapter({ optionalFeatures: true, scripts: {
      async create(_input, next) {
        const machine = next();
        await gate;
        return machine;
      },
      get(_id, next) {
        const machine = next();
        return machine && { ...machine, persistent: undefined };
      },
    } });
    const { machines } = setup(memory);
    const creating = machines.create({ provider, maxLifeMs: 10_000, lifetime: "persistent" });
    try {
      const [info] = await machines.list();
      const attached = await machines.attach(info);
      if (pause) {
        await attached.pause();
        await attached.resume();
      }
    } finally {
      finish();
    }
    const created = await creating;
    try {
      expect(created.extend).toBeTypeOf("function");
      const previous = created.expiresAt;
      expect(await created.extend!({ operationId: "test-extension", maxLifeMs: 20_000 })).toBeGreaterThan(previous);
    } finally {
      await created.stop();
    }
  });

  it.each([false, true])("evicts after a forced stop (failed = %s)", async (failed) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const get = vi.fn(memory.get);
    const stop = vi.fn(memory.stop);
    const { machines } = setup({
      ...memory, get, stop,
      pause: async (id, deadline) => ({ id, state: "paused", expiresAt: deadline + 1000 }),
    });
    const machine = await machines.create(options);
    const previous = (await memory.get(machine.id))!;
    if (failed) stop.mockRejectedValueOnce(new Error("test stop failed"));
    await expect(machine.pause()).rejects.toMatchObject({ code: failed ? "STOP_FAILED" : "RESULT_UNKNOWN" });
    get.mockResolvedValueOnce({ ...previous, expiresAt: previous.expiresAt + 1000 });
    const fresh = await machines.attach(machine);
    expect(fresh.expiresAt).toBe(previous.expiresAt + 1000);
    expect(machine.expiresAt).toBe(previous.expiresAt);
    await fresh.stop();
  });

  it("ignores a first attach reply read before a stop", async () => {
    const memory = createInMemoryAdapter();
    const info = await memory.create({ maxLifeMs, idempotencyKey: "test-first-attach" });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const get = vi.fn(memory.get).mockImplementationOnce(async () => {
      await gate;
      return info;
    });
    const { machines } = setup({ ...memory, get });
    const ref = { id: info.id, provider };
    const attaching = machines.attach(ref);
    await machines.stop(ref);
    finish();
    await expect(attaching).rejects.toMatchObject({ code: "MACHINE_LOST" });
    await expect(machines.attach(ref)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("evicts a paused leased machine at its hard deadline without a forward", async () => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter({ optionalFeatures: true });
      const get = vi.fn(memory.get);
      const { machines } = setup({ ...memory, get });
      const machine = await machines.create({ ...options, maxLifeMs: 1000 });
      await machine.pause();
      const deadline = machine.expiresAt;
      await vi.advanceTimersByTimeAsync(1000);
      get.mockResolvedValueOnce({ id: machine.id, state: "running", expiresAt: deadline + 1000 });
      const fresh = await machines.attach(machine);
      expect(fresh).toMatchObject({ state: "running", expiresAt: deadline + 1000 });
      expect(machine).toMatchObject({ state: "paused", expiresAt: deadline });
      await expect(machine.resume()).rejects.toMatchObject({ code: "MACHINE_LOST" });
      await fresh.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes an externally extended persistent deadline and closes forwards at the new expiry", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const closed = new Promise<void>((resolve) => { finish = resolve; });
      const close = vi.fn(async () => finish());
      const memory = createInMemoryAdapter();
      const adapter: RunFnAdapter = {
        ...memory,
        capabilities: { ...memory.capabilities, privateForward: true },
        forward: async () => ({ host: "127.0.0.1", port: 8080, closed, close }),
      };
      const { machines } = setup(adapter);
      const first = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
      const forward = await first.ports.forward({ port: 8080 });
      const initial = first.expiresAt;
      await vi.advanceTimersByTimeAsync(500);
      const secondClient = setup(adapter);
      const remote = await secondClient.machines.attach(first);
      const extended = await remote.extend!({ operationId: "test-extension", maxLifeMs: 1000 });
      const attached = await machines.attach(first);
      expect(extended).toBeGreaterThan(initial);
      expect(attached.expiresAt).toBe(extended);
      expect(first.expiresAt).toBe(extended);
      await vi.advanceTimersByTimeAsync(500);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      await forward.closed;
      await expect(forward.close()).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("forgets the persistent handle at its confirmed deadline (extended = %s)", async (extended) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter();
      const get = vi.fn(memory.get);
      const { machines } = setup({
        ...memory, get, capabilities: { ...memory.capabilities, exec: true },
        exec: async () => ({ exitCode: 0 }),
      });
      const machine = await machines.create({ provider, lifetime: "persistent", maxLifeMs: 1000 });
      if (extended) {
        await machine.extend!({ operationId: "test-extension", maxLifeMs: 2000 });
        await vi.advanceTimersByTimeAsync(1000);
        await expect(machine.exec("test-command", { timeoutMs: 100 })).resolves.toMatchObject({ reason: "exited" });
      }
      const deadline = machine.expiresAt;
      await vi.advanceTimersByTimeAsync(deadline - Date.now());
      const nextDeadline = deadline + 1000;
      get.mockResolvedValueOnce({ id: machine.id, expiresAt: nextDeadline });
      const next = await machines.attach(machine);
      expect(next.expiresAt).toBe(nextDeadline);
      expect(machine.expiresAt).toBe(deadline);
      await expect(machine.exec("test-command", { timeoutMs: 100 })).rejects.toMatchObject({ code: "MACHINE_LOST" });
      await expect(next.exec("test-command", { timeoutMs: 100 })).resolves.toMatchObject({ reason: "exited" });
      await next.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates, lists by provider and metadata, reattaches to and stops a machine", async () => {
    const { machines } = runfn({
      providers: [createInMemoryAdapter(), createInMemoryAdapter({ name: "second" })],
    });
    const first = await machines.create(options);
    const second = await machines.create({ provider: "second", maxLifeMs });
    const firstInfo = { id: first.id, provider, metadata: options.metadata, expiresAt: first.expiresAt };
    expect(await machines.list()).toMatchObject([firstInfo, { provider: "second", id: second.id }]);
    expect(await machines.list({ metadata: options.metadata })).toMatchObject([firstInfo]);
    expect(await machines.list({ provider })).toMatchObject([firstInfo]);
    await expect(machines.attach(first)).resolves.toMatchObject(firstInfo);
    await machines.stop(first);
    await expect(machines.attach(first)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await second.stop();
    expect(await machines.list()).toEqual([]);
  });

  it.each([1, 2])("recovers an allocation after %s unreadable create response(s)", async (badReplies) => {
    const getter = vi.fn(() => { throw new Error("unreadable test machine"); });
    let replies = 0;
    const create = vi.fn<NonNullable<InMemoryAdapterScripts["create"]>>((_request, next) => {
      const allocated = next();
      return ++replies <= badReplies ? Object.defineProperty({ ...allocated }, "id", { get: getter }) : allocated;
    });
    const { machines } = setup(createInMemoryAdapter({ scripts: { create } }));
    const request = { ...options, operationId: "test-unreadable-create" };
    const initial = machines.create(request);
    if (badReplies === 2) {
      await expect(initial).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true, operationId: request.operationId });
    } else {
      await expect(initial).resolves.toMatchObject({ provider });
    }
    const recovered = await machines.create(request);
    expect(create.mock.calls.map(([input]) => input.idempotencyKey)).toEqual(Array(3).fill(request.operationId));
    expect((await machines.list()).map(machine => machine.id)).toEqual([recovered.id]);
    expect(getter).not.toHaveBeenCalled();
    await recovered.stop();
  });

  it("checks leased exec options before reading their fields or joining signals", async () => {
    const memory = createInMemoryAdapter();
    const exec = vi.fn(async () => ({ exitCode: 0 }));
    const { machines } = setup({ ...memory, exec, capabilities: { ...memory.capabilities, exec: true } });
    const machine = await machines.create(options);
    const read = vi.fn(() => { throw new Error("test signal must not be read"); });
    const accessor = Object.defineProperty({ timeoutMs: 100 }, "signal", { get: read });
    try {
      for (const input of [undefined, { timeoutMs: 100, signal: {} },
        { timeoutMs: 100, signal: Object.create(AbortSignal.prototype) }, accessor]) {
        await expect(machine.exec("test-command", input as ExecOptions)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      }
      expect(read).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    } finally {
      await machine.stop();
    }
  });

  it("replays a lost response once with the same idempotency key and creates one machine", async () => {
    const create = vi.fn<NonNullable<InMemoryAdapterScripts["create"]>>();
    create.mockImplementationOnce((_input, next) => {
      next();
      throw new RunFnError("RESULT_UNKNOWN");
    });
    create.mockImplementation((_input, next) => next());
    const { machines } = setup(createInMemoryAdapter({ scripts: { create } }));
    const machine = await machines.create(options);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].idempotencyKey).toEqual(expect.any(String));
    expect(create.mock.calls[1][0]).toEqual(create.mock.calls[0][0]);
    expect(await machines.list()).toMatchObject([{ id: machine.id }]);
    await machines.create(options);
    expect(create.mock.calls[2][0].idempotencyKey).not.toBe(create.mock.calls[0][0].idempotencyKey);
  });

  it.each(["RESULT_UNKNOWN", "PROVIDER_BUSY"] as const)("bounds retries for %s", async (code) => {
    const create = vi.fn(() => { throw new RunFnError(code); });
    const { machines } = setup(createInMemoryAdapter({ scripts: { create } }));
    await expect(machines.create(options)).rejects.toMatchObject({ code, mayHaveRun: false });
    expect(create).toHaveBeenCalledTimes(code === "RESULT_UNKNOWN" ? 2 : 1);
  });

  it("keeps a lost create unresolved when its replay is rejected", async () => {
    const create = vi.fn<NonNullable<InMemoryAdapterScripts["create"]>>();
    create.mockImplementationOnce((_request, next) => {
      next();
      throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
    });
    create.mockRejectedValueOnce(new RunFnError("PROVIDER_BUSY", { retryAfterMs: 100 }));
    const { machines } = setup(createInMemoryAdapter({ scripts: { create } }));
    await expect(machines.create(options)).rejects.toMatchObject({ code: "RESULT_UNKNOWN", mayHaveRun: true });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toBe(create.mock.calls[0][0]);
    expect(await machines.list()).toHaveLength(1);
  });

  it("reports uncertainty from the replay even if the first create could not have run", async () => {
    const create = vi.fn()
      .mockRejectedValueOnce(new RunFnError("RESULT_UNKNOWN"))
      .mockRejectedValueOnce(new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true }));
    const { machines } = setup({ ...createInMemoryAdapter(), create });
    const operationId = "test-create-replay";
    await expect(machines.create({ ...options, operationId })).rejects.toMatchObject({
      code: "RESULT_UNKNOWN", mayHaveRun: true, operationId, message: expect.stringContaining("Retry the create"),
    });
    expect(create.mock.calls[1][0]).toBe(create.mock.calls[0][0]);
  });

  it("keeps the phase from a newer attach when an earlier reply arrives late", async () => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const get = vi.fn(memory.get);
    const { machines } = setup({ ...memory, get });
    const machine = await machines.create({ ...options, lifetime: "persistent" });
    await memory.pause!(machine.id, machine.expiresAt);
    const paused = await memory.get(machine.id);
    expect((await machines.attach(machine)).state).toBe("paused");
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    get.mockImplementationOnce(async () => { await gate; return paused; });
    const attaching = machines.attach(machine);
    try {
      await memory.resume!(machine.id, machine.expiresAt);
      expect((await machines.attach(machine)).state).toBe("running");
    } finally {
      finish();
      try { expect((await attaching).state).toBe("running"); }
      finally { await machine.stop(); }
    }
  });

  it("applies a newer attach after an earlier reply changes the phase", async () => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const get = vi.fn(memory.get);
    const { machines } = setup({ ...memory, get });
    const machine = await machines.create({ ...options, lifetime: "persistent" });
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { finishSecond = resolve; });
    try {
      const paused = await memory.pause!(machine.id, machine.expiresAt);
      get.mockImplementationOnce(async () => { await firstGate; return paused; });
      const first = machines.attach(machine);
      const running = await memory.resume!(machine.id, machine.expiresAt);
      get.mockImplementationOnce(async () => { await secondGate; return running; });
      const second = machines.attach(machine);
      finishFirst();
      expect((await first).state).toBe("paused");
      finishSecond();
      expect((await second).state).toBe("running");
    } finally {
      finishFirst();
      finishSecond();
      await machine.stop();
    }
  });

  it("refuses a duplicate provider, missing limits and unknown providers without an adapter call", async () => {
    const create = vi.fn();
    const adapter = createInMemoryAdapter({ scripts: { create } });
    expect(() => runfn({ providers: [adapter, adapter] })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const incomplete = { ...adapter, limits: { maxExecMs: 10_000 } } as RunFnAdapter;
    expect(() => setup(incomplete)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
    const { machines } = setup(adapter);
    await expect(machines.create({ provider: "missing", maxLifeMs })).rejects.toMatchObject({ code: "UNKNOWN_PROVIDER" });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("scoped use", () => {
  it.each(["returns", "throws", "aborts"] as const)("stops the machine when the callback %s", async (outcome) => {
    const stop = vi.fn<NonNullable<InMemoryAdapterScripts["stop"]>>((_id, next) => next());
    const { machines } = setup(createInMemoryAdapter({ scripts: { stop } }));
    const controller = new AbortController();
    const callbackError = new Error("test callback failed");
    const used = machines.use({ ...options, signal: controller.signal }, () => {
      if (outcome === "throws") throw callbackError;
      if (outcome === "returns") return "done";
      controller.abort(new Error("discard this abort reason"));
      return new Promise(() => {});
    });
    if (outcome === "returns") await expect(used).resolves.toBe("done");
    if (outcome === "throws") await expect(used).rejects.toBe(callbackError);
    if (outcome === "aborts") await expect(used).rejects.toMatchObject({ code: "ABORTED" });
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await machines.list()).toEqual([]);
  });

  it("does not create on a pre-aborted signal and stops a machine created before a late response", async () => {
    const controller = new AbortController();
    const create = vi.fn<NonNullable<InMemoryAdapterScripts["create"]>>();
    create.mockImplementation((_input, next) => {
      controller.abort();
      return next();
    });
    const { machines } = setup(createInMemoryAdapter({ scripts: { create } }));
    const callback = vi.fn();
    await expect(machines.use({ ...options, signal: AbortSignal.abort() }, callback))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(create).not.toHaveBeenCalled();
    await expect(machines.use({ ...options, signal: controller.signal }, callback))
      .rejects.toMatchObject({ code: "ABORTED" });
    expect(create).toHaveBeenCalledTimes(1);
    expect(callback).not.toHaveBeenCalled();
    expect(await machines.list()).toEqual([]);
  });

  it("reports cleanup failure after a successful callback", async () => {
    const { machines } = setup(createInMemoryAdapter({
      scripts: { stop() { throw new Error("stop failed at provider"); } },
    }));
    await expect(machines.use(options, () => "done")).rejects.toMatchObject({ code: "STOP_FAILED" });
  });

  it("reports both the callback and cleanup failures when both fail", async () => {
    const callbackError = new Error("test callback failed");
    const { machines } = setup(createInMemoryAdapter({ scripts: { stop() { throw new Error("test stop failed"); } } }));
    await expect(machines.use(options, () => { throw callbackError; })).rejects.toMatchObject({
      name: "AggregateError",
      errors: [callbackError, expect.objectContaining({ code: "STOP_FAILED" })],
    });
  });
});

describe("provider boundary", () => {
  const forms = [
    apiKey,
    encodeURIComponent(apiKey),
    Buffer.from(apiKey).toString("base64"),
    Buffer.from(apiKey).toString("base64url"),
  ];

  it("recognizes exact, selectively percent-escaped and form-encoded keys", () => {
    const match = secretMatcher(["example-api-key", "test key+phrase"]);
    expect(match("example-api-key")).toBe(true);
    expect(match("example%2dapi%2dkey")).toBe(true);
    expect(match("test+key%2bphrase")).toBe(true);
    expect(match("example key phrase")).toBe(false);
  });

  it("recognizes a key escaped twice in JSON but not three times", () => {
    const match = secretMatcher(['test-"käse\\key"']);
    const once = String.raw`test-\"k\u00e4se\\key\"`;
    const twice = JSON.stringify(once).slice(1, -1);
    for (const text of [once, twice, twice.replace("e4", "E4"), encodeURIComponent(twice)]) {
      expect(match("before " + text + " after")).toBe(true);
    }
    expect(match(JSON.stringify(twice).slice(1, -1))).toBe(false);
    expect(match(String.raw`before test-\\\"k\\u00e4se\\\\other\\\" after`)).toBe(false);
  });

  it.each(forms)("discards unsafe error details in form %s", async (value) => {
    const hiddenGetter = vi.fn(() => value);
    const { machines } = setup(createInMemoryAdapter({
      secrets: [apiKey],
      scripts: {
        create() {
          const error = Object.assign(new Error("provider said " + value, { cause: { secret: value } }), {
            code: "PROVIDER_BUSY",
            providerCode: value,
            requestId: value,
            retryAfterMs: 1200,
            details: { secret: value },
          });
          Object.defineProperty(error, "stack", { get: hiddenGetter });
          throw error;
        },
      },
    }));
    const error = await machines.create(options).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RunFnError);
    expect(error).toMatchObject({ code: "PROVIDER_BUSY", mayHaveRun: false, retryAfterMs: 1200 });
    const failure = error as RunFnError;
    expect(failure.cause).toBeUndefined();
    expect(String(failure)).not.toContain(value);
    expect(failure.stack).not.toContain(value);
    expect(JSON.stringify(failure)).not.toContain(value);
    expect(hiddenGetter).not.toHaveBeenCalled();
  });

  it("keeps safe diagnostic identifiers when translating errors, including thrown RunFnErrors", async () => {
    const original = new RunFnError("AUTH_FAILED", { providerCode: "Unauthorized", requestId: "test-request-1" });
    const { machines } = setup(createInMemoryAdapter({ scripts: { create() { throw original; } } }));
    const error = await machines.create(options).catch((reason: unknown) => reason);
    expect(error).not.toBe(original);
    expect(error).toMatchObject({
      code: "AUTH_FAILED", providerCode: "Unauthorized", requestId: "test-request-1", mayHaveRun: false,
    });
  });

  it.each(forms)("rejects input containing the credential form %s before adapter I/O", async (value) => {
    const create = vi.fn();
    const list = vi.fn();
    const { machines } = setup(createInMemoryAdapter({ secrets: [apiKey], scripts: { create, list } }));
    const inputs = [
      { ...options, template: value },
      { ...options, metadata: { owner: "prefix-" + value } },
      { ...options, metadata: { [value]: "test-value" } },
      { ...options, provider: value },
      { ...options, [value]: "test-value" },
    ];
    for (const input of inputs) {
      await expect(machines.create(input)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    await expect(machines.list({ metadata: { owner: value } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(create).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(checkedStringMap({ ENV_NAME: value }, secretMatcher([apiKey]))).toBeUndefined();
  });

  it("screens inputs and outputs against every registered provider's credentials", async () => {
    const adapter = createInMemoryAdapter({
      scripts: { create(_options, next) { return { ...next(), metadata: { owner: apiKey }, secret: apiKey }; } },
    });
    const { machines } = runfn({ providers: [adapter, createInMemoryAdapter({ name: "second", secrets: [apiKey] })] });
    await expect(machines.create({ provider, maxLifeMs, template: apiKey })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    const machine = await machines.create(options);
    expect(JSON.stringify(machine)).not.toContain(apiKey);
    expect(machine.metadata).toBeUndefined();
    await machine.stop();
  });

  it.each(["base64", "base64url"] as const)("checks credentials encoded inside a %s payload", async (encoding) => {
    const payload = Buffer.from("x" + apiKey + "y").toString(encoding);
    const create = vi.fn(() => {
      throw new RunFnError("AUTH_FAILED", { providerCode: "error:" + payload, requestId: payload });
    });
    const { machines } = setup(createInMemoryAdapter({ secrets: [apiKey], scripts: { create } }));
    await expect(machines.create({ ...options, metadata: { owner: payload } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(create).not.toHaveBeenCalled();
    const error = await machines.create(options).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "AUTH_FAILED" });
    expect(error).not.toHaveProperty("providerCode");
    expect(error).not.toHaveProperty("requestId");
  });

  it("checks rotated credentials before sending fields and after adapter I/O", async () => {
    let activeKey = "test-initial-key";
    const create = vi.fn(() => {
      const oldKey = activeKey;
      activeKey = "test-key-after-call";
      throw new RunFnError("AUTH_FAILED", { providerCode: oldKey, requestId: activeKey });
    });
    const base = createInMemoryAdapter({ scripts: { create } });
    const { machines } = setup({ ...base, get secrets() { return [activeKey]; } });
    activeKey = "test-key-before-call";
    await expect(machines.create({ ...options, template: activeKey }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(create).not.toHaveBeenCalled();
    const error = await machines.create(options).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "AUTH_FAILED" });
    expect(error).not.toHaveProperty("providerCode");
    expect(error).not.toHaveProperty("requestId");
  });

  it("reports only routing fields when stop fails after metadata becomes sensitive", async () => {
    const secrets: string[] = [];
    const base = createInMemoryAdapter({ secrets });
    const { machines } = setup({ ...base, stop: async () => { throw new Error("test stop failure"); } });
    const machine = await machines.create(options);
    secrets.push(options.metadata.owner);
    const error = await machine.stop().catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "STOP_FAILED" });
    expect(error).toMatchObject({ machine: { provider, id: machine.id } });
    expect((error as RunFnError).machine).toEqual({ provider, id: machine.id });
  });

  it("does not replay metadata that became sensitive while the original create ran", async () => {
    const secrets: string[] = [];
    const create = vi.fn(() => {
      secrets.push(options.metadata.owner);
      throw new RunFnError("RESULT_UNKNOWN");
    });
    const { machines } = setup(createInMemoryAdapter({ secrets, scripts: { create } }));
    await expect(machines.create(options)).rejects.toMatchObject({ code: "RESULT_UNKNOWN" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed provider results without running response accessors", async () => {
    const getId = vi.fn(() => { throw new Error(apiKey); });
    const get = vi.fn(() => Object.defineProperty({ expiresAt: Date.now() + maxLifeMs }, "id", { get: getId }) as {
      id: string; expiresAt: number;
    });
    const { machines } = setup(createInMemoryAdapter({ secrets: [apiKey], scripts: { get } }));
    await expect(machines.attach({ provider, id: "machine-1" })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(getId).not.toHaveBeenCalled();
  });

  it("imports the SDK and creates a machine with process.env inaccessible", async () => {
    const result = await build({
      stdin: { contents: 'export * from "./index.ts"; export * from "./testing.ts";',
        resolveDir: fileURLToPath(new URL("..", import.meta.url)) },
      bundle: true, platform: "node", format: "cjs", write: false,
    });
    const bundle = Buffer.from(result.outputFiles[0].contents).toString("base64");
    // Load Node's builtins before installing the tripwire. The ESM loader itself reads the environment.
    const script = `
      require("node:crypto");
      require("node:util");
      require("node:events");
      const { Buffer } = require("node:buffer");
      const load = new Function("exports", "module", "require", Buffer.from(${JSON.stringify(bundle)}, "base64").toString());
      const fail = () => { throw new Error("process.env was accessed"); };
      Object.defineProperty(process, "env", { get: fail });
      const entry = { exports: {} };
      load(entry.exports, entry, require);
      void (async () => {
        const { runfn, createInMemoryAdapter } = entry.exports;
        const { machines } = runfn({ providers: [createInMemoryAdapter()] });
        const machine = await machines.create({ provider: "memory", maxLifeMs: 60000 });
        if (typeof machine.id !== "string") throw new Error("machine not created");
        await machine.stop();
      })();
    `;
    const child = spawnSync(process.execPath, ["--input-type=commonjs"], { input: script, timeout: 5000, encoding: "utf8" });
    expect(child.error).toBeUndefined();
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
  });
});

describe("adapter conformance", () => {
  it("passes the in-memory adapter's lifecycle and leaves no machine behind", async () => {
    const adapter = createInMemoryAdapter();
    expect(await runAdapterSuite(adapter)).toEqual({
      ok: true, passed: ["create", "idempotent create", "list by metadata", "attach", "persistent extension", "stop", "stop"], failed: [],
    });
    expect(await adapter.list()).toEqual([]);
  });

  it("fails an adapter that reports an older extension on replay", async () => {
    const memory = createInMemoryAdapter();
    let first: number | undefined;
    const adapter = {
      ...memory,
      async extend(id: string, request: Parameters<NonNullable<RunFnAdapter["extend"]>>[1]) {
        const deadline = await memory.extend!(id, request);
        first ??= deadline;
        return request.maxLifeMs < 60_000 ? first : deadline;
      },
    };
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: false, failed: ["persistent extension"] });
    expect(await adapter.list()).toEqual([]);
  });

  it.each(["missing marker", "unchanged deadline"] as const)("rejects a persistent adapter with a %s", async (fault) => {
    const memory = createInMemoryAdapter();
    const get = async (id: string) => {
      const info = await memory.get(id);
      return fault === "missing marker" && info ? { ...info, persistent: undefined } : info;
    };
    const extend = fault === "unchanged deadline" ? async (id: string) => (await get(id))!.expiresAt : memory.extend;
    expect(await runAdapterSuite({ ...memory, get, extend })).toMatchObject({ ok: false, failed: ["persistent extension"] });
    expect(await memory.list()).toEqual([]);
  });

  it("accepts a persistent adapter that reports the marker on get", async () => {
    const adapter = createInMemoryAdapter({ scripts: {
      create(_input, next) { return { ...next(), persistent: undefined }; },
    } });
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: true, failed: [] });
    expect(await adapter.list()).toEqual([]);
  });

  it("fails before I/O for a capability without its method", async () => {
    const create = vi.fn();
    const base = createInMemoryAdapter({ scripts: { create } });
    const adapter = { ...base, capabilities: { ...base.capabilities, exec: true } };
    expect(await runAdapterSuite(adapter)).toEqual({ ok: false, passed: [], failed: ["exec"] });
    expect(create).not.toHaveBeenCalled();
  });

  it("fails the create check when public creation requires a deadline", async () => {
    const create = vi.fn();
    const base = createInMemoryAdapter({ scripts: { create } });
    const adapter = { ...base, capabilities: { ...base.capabilities, deadline: false } };
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: false, failed: ["create"] });
    expect(create).not.toHaveBeenCalled();
  });

  it("uses the whole lifetime when a nonrenewable test lease exceeds one minute", async () => {
    const { renew: _renew, ...memory } = createInMemoryAdapter();
    const adapter = { ...memory, capabilities: { ...memory.capabilities, renew: false },
      limits: { ...memory.limits, maxLifeMs: 120_000 } };
    const create = vi.spyOn(adapter, "create");
    const result = await runAdapterSuite(adapter, { maxLifeMs: 120_000 });
    expect(result).toMatchObject({ ok: true, failed: [] });
    expect(create.mock.calls[0][0].leaseMs).toBe(120_000);
    expect(await adapter.list()).toEqual([]);
  });

  it.each([false, true])("requires renewal of the confirmed lease (requested full lease = %s)", async (full) => {
    const base = createInMemoryAdapter();
    const renew = vi.fn(async (_id, deadline: number) => deadline);
    const adapter: RunFnAdapter = { ...base, renew, create: (input) => base.create(
      full && input.lifetime !== "persistent" ? { ...input, leaseMs: 10_000 } : input,
    ) };
    expect(await runAdapterSuite(adapter, { leaseMs: full ? maxLifeMs : 10_000 }))
      .toMatchObject({ ok: false, failed: ["attach"] });
    expect(renew).toHaveBeenCalledOnce();
    expect(await base.list()).toEqual([]);
  });

  it.each([false, true])("exercises advertised renewal by default and reports a full-length lease (explicit = %s)", async (explicit) => {
    const base = createInMemoryAdapter();
    const renew = vi.fn(base.renew!);
    const result = await runAdapterSuite({ ...base, renew }, explicit ? { maxLifeMs, leaseMs: maxLifeMs } : {});
    expect(result.ok).toBe(true);
    if (explicit) {
      expect(renew).not.toHaveBeenCalled();
      expect(result.skipped).toEqual(["renew: lease already reaches the hard deadline"]);
    } else {
      expect(renew).toHaveBeenCalledOnce();
      expect(result.skipped).toBeUndefined();
    }
  });

  it("recovers and stops a machine when the suite loses the first create response", async () => {
    const create = vi.fn<NonNullable<InMemoryAdapterScripts["create"]>>((_input, next) => next());
    create.mockImplementationOnce((_input, next) => {
      next();
      throw new RunFnError("RESULT_UNKNOWN");
    });
    const adapter = createInMemoryAdapter({ scripts: { create } });
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: true });
    expect(create.mock.calls[1][0]).toBe(create.mock.calls[0][0]);
    expect(await adapter.list()).toEqual([]);
  });

  it("reports unresolved cleanup when the suite cannot recover a lost create", async () => {
    const create = vi.fn(() => { throw new RunFnError("RESULT_UNKNOWN"); });
    const adapter = createInMemoryAdapter({ scripts: { create } });
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: false, failed: ["create", "cleanup unresolved"] });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("fails an adapter that ignores the metadata filter", async () => {
    const adapter = createInMemoryAdapter();
    const unfiltered = { ...adapter, list: () => adapter.list() };
    expect(await runAdapterSuite(unfiltered)).toMatchObject({ ok: false, failed: ["list by metadata"] });
    expect(await adapter.list()).toEqual([]);
  });

  it("waits for the metadata match before checking other metadata", async () => {
    const list = vi.fn<NonNullable<InMemoryAdapterScripts["list"]>>((_metadata, next) => next());
    list.mockReturnValueOnce([]);
    const adapter = createInMemoryAdapter({ scripts: { list } });
    expect(await runAdapterSuite(adapter)).toMatchObject({ ok: true, failed: [] });
    expect(list).toHaveBeenCalledTimes(3);
    const [first, second, other] = list.mock.calls.map(([metadata]) => metadata?.runfnSuite);
    expect(second).toBe(first);
    expect(other).toBe(`different-${first}`);
  });

  it.each([
    { fault: "missing", reason: { total: 0, machineMatches: 0 }, elapsed: 10_000 },
    { fault: "slow", reason: { total: 0, machineMatches: 0 }, elapsed: 10_000 },
    { fault: "slow negative", reason: { total: 0, machineMatches: 0 }, elapsed: 10_000 },
    { fault: "duplicate", reason: { total: 2, machineMatches: 1 }, elapsed: 0 },
    { fault: "wrong filter", reason: { otherMetadataMatches: 1 }, elapsed: 0 },
    { fault: "error", reason: { code: "PROVIDER_BUSY" }, elapsed: 0 },
  ])("reports a $fault metadata listing safely", async ({ fault, reason, elapsed }) => {
    vi.useFakeTimers();
    try {
      const memory = createInMemoryAdapter();
      const start = Date.now();
      const list = vi.fn<RunFnAdapter["list"]>(async metadata => {
        if (fault === "error") throw new RunFnError("PROVIDER_BUSY", { providerCode: "test-private-provider-code" });
        if (fault === "slow" || (fault === "slow negative" && metadata?.runfnSuite.startsWith("different-"))) {
          await new Promise(resolve => setTimeout(resolve, 20_000));
          return [];
        }
        if (fault === "missing") return [];
        if (fault === "wrong filter") return memory.list();
        const matches = await memory.list(metadata);
        if (fault === "slow negative") return matches;
        return [...matches, { ...matches[0], id: "test-duplicate-machine" }];
      });
      const suite = runAdapterSuite({ ...memory, list }).then(result => ({ result, elapsed: Date.now() - start }));
      await vi.advanceTimersByTimeAsync(20_000);
      const { result, elapsed: actualElapsed } = await suite;
      expect(result.failed).toEqual(["list by metadata"]);
      expect(result.reasons).toEqual([{ step: "list by metadata", ...reason }]);
      expect(actualElapsed).toBe(elapsed);
      expect(await memory.list()).toEqual([]);
      if (fault === "error" || fault === "duplicate" || fault === "slow") expect(list).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
