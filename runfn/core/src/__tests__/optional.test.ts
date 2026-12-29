import { inspect } from "node:util";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runfn, RunFnError, type RunFnAdapter, type ServiceLog } from "../index.js";
import { createInMemoryAdapter, runAdapterSuite } from "../testing.js";

const provider = "memory";
const lifetime = { provider, maxLifeMs: 20_000, leaseMs: 6_000 };

const plan = { argv: ["test-command"], operationId: "test-operation", generation: 1, port: 3000, cwd: "src" } as const;
const emptyWorkspace = { operationId: "test-workspace", baseDigest: "a".repeat(64), digest: "a".repeat(64), updates: [], deletes: [] };
const ready = { state: "running", bootId: "test-boot" } as const;
const log = (text: string, cursor = "v1:0"): ServiceLog => ({ cursor, text, timestamp: 1, stream: "stdout" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function serviceAdapter(serviceLogs: NonNullable<RunFnAdapter["serviceLogs"]>): RunFnAdapter {
  const memory = createInMemoryAdapter();
  return {
    ...memory, capabilities: { ...memory.capabilities, supervisedService: true },
    applyService: async () => ready, serviceStatus: async () => ready, serviceLogs,
  };
}

afterEach(() => vi.useRealTimers());

it("refuses optional operations when the adapter does not declare them", async () => {
  const run = runfn({ providers: [createInMemoryAdapter()] });
  const machine = await run.machines.create(lifetime);
  try {
    await expect(machine.pause()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(machine.resume()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(machine.ports.url(3000)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(machine.snapshots.create({ name: "test-image" })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(run.snapshots.list({ provider })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(run.snapshots.delete({ provider, id: "test-image" })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(run.machines.create({ ...lifetime, snapshot: { provider, id: "test-image" } }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
  } finally {
    await machine.stop();
  }
});

it("keeps the declared capabilities and provider methods together", () => {
  const adapter = createInMemoryAdapter({ optionalFeatures: true });
  const { listSnapshots: _missing, ...incomplete } = adapter;
  expect(() => runfn({ providers: [incomplete] })).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  expect(() => runfn({ providers: [{ ...adapter, capabilities: { ...adapter.capabilities, pause: false } }] }))
    .toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});

it("lists all matching snapshot pages, starts a fresh machine, and deletes only the requested snapshot", async () => {
  const adapter = createInMemoryAdapter({ optionalFeatures: true });
  const create = vi.spyOn(adapter, "create");
  const run = runfn({ providers: [adapter] });
  const machine = await run.machines.create(lifetime);
  const first = await machine.snapshots.create({ name: "test-suite-first" });
  const second = await machine.snapshots.create({ name: "test-suite-second" });
  const unrelated = await machine.snapshots.create({ name: "other-test-snapshot" });
  await machine.stop();

  expect(await run.snapshots.list({ provider, prefix: "test-suite-" })).toEqual([first, second]);
  expect(first).toMatchObject({ provider, contents: "filesystem" });
  const restored = await run.machines.create({ ...lifetime, snapshot: second });
  expect(restored.id).not.toBe(machine.id);
  expect(create.mock.lastCall?.[0].snapshot).toBe(second.id);
  await restored.stop();
  await run.snapshots.delete(first);
  expect(await run.snapshots.list({ provider })).toEqual([second, unrelated]);
  await Promise.all([run.snapshots.delete(second), run.snapshots.delete(unrelated)]);
});

describe("paused machines", () => {
  it.each(["transport failure", "unreadable reply"] as const)("keeps resume ambiguous after a %s", async (fault) => {
    const memory = createInMemoryAdapter({ optionalFeatures: true });
    const pause = vi.fn(memory.pause!);
    const adapter: RunFnAdapter = {
      ...memory, pause,
      async resume(id, deadline) {
        if (fault === "transport failure") throw new Error("test connection failed during resume");
        await memory.resume!(id, deadline);
        return { id: "", expiresAt: deadline };
      },
    };
    const machine = await runfn({ providers: [adapter] }).machines.create(lifetime);
    try {
      await machine.pause();
      await expect(machine.resume()).rejects.toMatchObject(fault === "transport failure"
        ? { code: "PROVIDER_UNAVAILABLE" }
        : { code: "RESULT_UNKNOWN", mayHaveRun: true });
      expect(machine.state).toBeUndefined();
      await expect(machine.pause()).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
      expect(pause).toHaveBeenCalledOnce();
    } finally {
      await machine.stop();
    }
  });

  it.each(["pause", "resume"] as const)("recovers the phase and lease after a definite %s refusal", async (method) => {
    vi.useFakeTimers();
    const adapter = createInMemoryAdapter({ optionalFeatures: true });
    const change = vi.fn(adapter[method]!).mockRejectedValueOnce(new RunFnError("PROVIDER_BUSY"));
    const renew = vi.spyOn(adapter, "renew");
    const machine = await runfn({ providers: [{ ...adapter, [method]: change }] }).machines.create(lifetime);
    try {
      if (method === "resume") await machine.pause();
      await expect(machine[method]()).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
      expect(machine.state).toBe(method === "pause" ? "running" : "paused");
      await vi.advanceTimersByTimeAsync(2100);
      expect(renew).toHaveBeenCalledTimes(method === "pause" ? 1 : 0);
      await expect(machine[method]()).resolves.toBeUndefined();
      expect(change).toHaveBeenCalledTimes(2);
    } finally {
      await machine.stop();
    }
  });

  it("suspends renewal during pause, then resumes within the original deadline", async () => {
    vi.useFakeTimers();
    const adapter = createInMemoryAdapter({ optionalFeatures: true });
    const renew = vi.spyOn(adapter, "renew");
    const run = runfn({ providers: [adapter] });
    const machine = await run.machines.create(lifetime);
    const deadline = machine.expiresAt;
    await machine.pause();
    await vi.advanceTimersByTimeAsync(6500);
    const attached = await run.machines.attach(machine);
    expect(attached.state).toBe("paused");
    expect(attached.expiresAt).toBe(deadline);
    expect(renew).not.toHaveBeenCalled();
    await attached.resume();
    await vi.advanceTimersByTimeAsync(2100);
    expect(attached.state).toBe("running");
    expect(attached.expiresAt).toBe(deadline);
    expect(renew).toHaveBeenCalledTimes(1);
    await machine.stop();
  });

  it("cannot resume a paused machine after its original hard deadline", async () => {
    vi.useFakeTimers();
    const adapter = createInMemoryAdapter({ optionalFeatures: true });
    const run = runfn({ providers: [adapter] });
    const machine = await run.machines.create(lifetime);
    await machine.pause();
    await vi.advanceTimersByTimeAsync(lifetime.maxLifeMs + 1);
    await expect(machine.resume()).rejects.toMatchObject({ code: "MACHINE_LOST" });
    await expect(run.machines.attach(machine)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

it("keeps reading service logs and taking snapshots during an extension", async () => {
  const service = serviceAdapter(async function* () {
    yield log("first\n", "v1:0");
    yield log("second\n", "v1:1");
  });
  const memory = createInMemoryAdapter({ optionalFeatures: true });
  const gate = deferred<void>();
  const adapter: RunFnAdapter = {
    ...memory, capabilities: { ...memory.capabilities, supervisedService: true },
    applyService: service.applyService, serviceStatus: service.serviceStatus, serviceLogs: service.serviceLogs,
    async extend(id, options) { await gate.promise; return memory.extend!(id, options); },
  };
  const machine = await runfn({ providers: [adapter] }).machines.create({ provider, maxLifeMs: 10_000, lifetime: "persistent" });
  const logs = machine.service!.logs({ follow: true })[Symbol.asyncIterator]();
  expect(await logs.next()).toMatchObject({ value: { text: "first\n" } });
  const extending = machine.extend!({ operationId: "test-extension", maxLifeMs: 20_000 });
  const reads = Promise.allSettled([logs.next(), machine.snapshots.create({ name: "test-during-extension" })]);
  try {
    expect(await reads).toMatchObject([{ status: "fulfilled", value: { value: { text: "second\n" } } }, { status: "fulfilled" }]);
  } finally {
    gate.resolve();
    await extending;
    await logs.return!();
    await machine.stop();
  }
});

it.each(["extend", "pause", "resume"] as const)("handles an in-flight forward reply during %s", async (method) => {
  const memory = createInMemoryAdapter({ optionalFeatures: true });
  const gate = deferred<void>();
  const opened = deferred<Awaited<ReturnType<NonNullable<RunFnAdapter["forward"]>>>>();
  const adapter: RunFnAdapter = {
    ...memory, capabilities: { ...memory.capabilities, privateForward: true },
    forward: () => opened.promise,
    async extend(id, options) { await gate.promise; return memory.extend!(id, options); },
    async pause(id, deadline) { if (method === "pause") await gate.promise; return memory.pause!(id, deadline); },
    async resume(id, deadline) { await gate.promise; return memory.resume!(id, deadline); },
  };
  const close = vi.fn(async () => {});
  const machine = await runfn({ providers: [adapter] }).machines.create({ ...lifetime, leaseMs: undefined, lifetime: "persistent" });
  const forward = machine.ports.forward({ port: 3000 });
  void forward.catch(() => {});
  if (method === "resume") await machine.pause();
  const changing = method === "extend" ? machine.extend!({ operationId: "test-extension", maxLifeMs: 30_000 }) : machine[method]();
  try {
    opened.resolve({ host: "127.0.0.1", port: 3000, close, closed: new Promise(() => {}) });
    if (method === "extend") {
      await expect(forward).resolves.toMatchObject({ port: 3000 });
      expect(close).not.toHaveBeenCalled();
    } else {
      await expect(forward).rejects.toMatchObject({ code: "PROVIDER_BUSY" });
      expect(close).toHaveBeenCalledOnce();
    }
  } finally {
    gate.resolve();
    await changing;
    await machine.stop();
  }
});

it("rejects an invalid forward whose settlement rejects during cleanup", async () => {
  const memory = createInMemoryAdapter();
  const closed = deferred<void>();
  const close = vi.fn(async () => {
    closed.reject(new Error("test forward closed"));
    await Promise.resolve();
  });
  const run = runfn({ providers: [{
    ...memory, capabilities: { ...memory.capabilities, privateForward: true },
    forward: async () => ({ host: "127.0.0.1", port: 0, closed: closed.promise, close }),
  }] });
  const machine = await run.machines.create(lifetime);
  try {
    await expect(machine.ports.forward({ port: 3000 })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await machine.stop();
  }
});

it("does not dispatch forwarding options that change when read", async () => {
  const memory = createInMemoryAdapter();
  const forward = vi.fn(async (_id: string, { port }: { port: number }) => ({
    host: "127.0.0.1" as const, port, closed: Promise.resolve(), close: async () => {},
  }));
  const machine = await runfn({ providers: [{
    ...memory, capabilities: { ...memory.capabilities, privateForward: true }, forward,
  }] }).machines.create(lifetime);
  try {
    let port = 3000;
    await expect(machine.ports.forward({ get port() { return port++; } })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(forward).not.toHaveBeenCalled();
  } finally {
    await machine.stop();
  }
});

it("never returns a public port URL without explicit consent", async () => {
  const adapter = createInMemoryAdapter({ optionalFeatures: true });
  const exposePort = vi.fn(adapter.portUrl!);
  const run = runfn({ providers: [{ ...adapter, portUrl: exposePort }] });
  const machine = await run.machines.create(lifetime);
  try {
    expect(await machine.ports.url(3000)).toMatchObject({ public: false });
    exposePort.mockResolvedValue({ url: "https://public.example.test/", public: true });
    await expect(machine.ports.url(3000)).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    await expect(machine.ports.url(3000, { public: true })).resolves.toMatchObject({ public: true });
  } finally {
    await machine.stop();
  }
});

describe("access headers of a private port URL", () => {
  const url = "https://private.example.test/";
  async function reply(value: unknown) {
    const adapter = createInMemoryAdapter({ optionalFeatures: true });
    const run = runfn({ providers: [{ ...adapter, secrets: ["test-adapter-key"], portUrl: async () => value as never }] });
    const machine = await run.machines.create(lifetime);
    try {
      return await machine.ports.url(3000);
    } finally {
      await machine.stop();
    }
  }

  it("returns them without showing them in a log or in JSON", async () => {
    const address = await reply({ url, public: false, headers: { "x-access": "test-port-token" } });
    expect(address.headers).toEqual({ "x-access": "test-port-token" });
    expect(Object.isFrozen(address.headers)).toBe(true);
    expect(inspect(address) + JSON.stringify(address)).not.toContain("test-port-token");
    expect((await reply({ url, public: false })).headers).toBeUndefined();
  });

  it.each([
    ["a list", ["test-port-token"]],
    ["a value that is no text", { "x-access": 1 }],
    ["an empty value", { "x-access": "" }],
    ["a line break", { "x-access": "test-port-token\r\nx-other: 1" }],
    ["an invalid name", { "x access": "test-port-token" }],
    ["a name given twice", { "x-access": "test-port-token", "X-Access": "test-port-token" }],
    ["a header of the request itself", { Host: "test-port-token.example.test" }],
    ["the adapter's own key", { "x-access": "test-adapter-key" }],
  ])("refuses %s without repeating it", async (_name, headers) => {
    const error = await reply({ url, public: false, headers }).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(inspect(error)).not.toMatch(/test-port-token|test-adapter-key/);
  });

  it("refuses to send them without TLS", async () => {
    await expect(reply({ url: "http://private.example.test/", public: false, headers: { "x-access": "test-port-token" } }))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });

  it.each([
    "https://test-adapter-\nkey.example.test/",
    "https://private.example.test/test-adapter%2D\nkey",
  ])("screens the parsed URL before returning %j", async (url) => {
    await expect(reply({ url, public: false })).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
  });
});

it.each(["closed", "close"] as const)("screens a forward's rejected %s with the opening and current credentials", async (method) => {
  const memory = createInMemoryAdapter();
  const closed = deferred<void>();
  const oldKey = "test-key-at-forward-open";
  const newKey = "test-key-at-forward-close";
  let key = oldKey;
  const failure = () => Object.assign(new Error(oldKey, { cause: newKey }), { providerCode: oldKey, requestId: newKey });
  const adapter: RunFnAdapter = {
    ...memory, capabilities: { ...memory.capabilities, privateForward: true },
    get secrets() { return [key]; },
    async forward() {
      return { host: "127.0.0.1", port: 3000, close: async () => {
        if (method === "close") throw failure();
      }, closed: closed.promise };
    },
  };
  const machine = await runfn({ providers: [adapter] }).machines.create(lifetime);
  try {
    const forward = await machine.ports.forward({ port: 3000 });
    key = newKey;
    if (method === "closed") closed.reject(failure());
    const error = await (method === "close" ? forward.close() : forward.closed).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(inspect(error)).not.toContain(oldKey);
    expect(inspect(error)).not.toContain(newKey);
  } finally {
    await machine.stop();
  }
});

it.each(["iterator return", "machine stop"] as const)("calls %s even when the credential registry breaks", async (method) => {
  const credential = "test-unreadable-registry-value";
  const close = vi.fn(async () => { throw new RunFnError("PROVIDER_BUSY", { requestId: credential }); });
  const service = serviceAdapter(() => ({
    [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false, value: log("safe\n") }), return: close }),
  }));
  const stop = vi.fn(async () => { throw new RunFnError("PROVIDER_BUSY", { providerCode: credential }); });
  let readable = true;
  const machine = await runfn({ providers: [{
    ...service, stop,
    get secrets() {
      if (!readable) throw new Error(credential);
      return [credential];
    },
  }] }).machines.create(lifetime);
  const logs = machine.service!.logs()[Symbol.asyncIterator]();
  await logs.next();
  readable = false;
  try {
    const cleanup = method === "iterator return" ? logs.return!() : machine.stop();
    const error = await cleanup.catch((cause: unknown) => cause);
    expect(method === "iterator return" ? close : stop).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ code: method === "iterator return" ? "PROVIDER_BUSY" : "STOP_FAILED" });
    expect(inspect(error)).not.toContain(credential);
  } finally {
    readable = true;
    await logs.return!().catch(() => {});
    await service.stop(machine.id);
  }
});

it.each(["null", "accessor", "empty ID", "space in ID", "colon in ID", "oversize ID"] as const)(
  "validates a service request with %s before dispatch", async (fault) => {
    const service = serviceAdapter(async function* () {});
    const applyService = vi.fn(service.applyService!);
    const machine = await runfn({ providers: [{ ...service, applyService }] }).machines.create(lifetime);
    const getter = vi.fn(() => plan.argv);
    const inputs = {
      "null": null, accessor: { ...plan, get argv() { return getter(); } },
      "empty ID": { ...plan, operationId: "" }, "space in ID": { ...plan, operationId: "test apply" },
      "colon in ID": { ...plan, operationId: "test:apply" }, "oversize ID": { ...plan, operationId: "x".repeat(129) },
    };
    try {
      await expect(machine.service!.apply(inputs[fault] as typeof plan)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(getter).not.toHaveBeenCalled();
      expect(applyService).not.toHaveBeenCalled();
    } finally {
      await machine.stop();
    }
  },
);

it("checks service environment names and values before sending a copy", async () => {
  const adapter = createInMemoryAdapter();
  const registered = "TEST_ADAPTER_KEY";
  const status = { state: "running", bootId: "test-boot" } as const;
  const applyService = vi.fn<NonNullable<RunFnAdapter["applyService"]>>().mockResolvedValue(status);
  const run = runfn({ providers: [{
    ...adapter, secrets: [registered], capabilities: { ...adapter.capabilities, supervisedService: true },
    applyService, serviceStatus: async () => status, async *serviceLogs() {},
  }] });
  const machine = await run.machines.create(lifetime);
  try {
    await expect(machine.service!.apply({ ...plan, env: { [registered]: "safe" } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(machine.service!.apply({ ...plan, env: { VALUE: registered } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    for (const cwd of ["./", "./app", "app/.", "..", "../outside"]) {
      await expect(machine.service!.apply({ ...plan, cwd })).rejects.toMatchObject({ code: "PATH_OUTSIDE" });
    }
    await expect(machine.service!.apply({ ...plan, env: { "BAD-NAME": "safe" } }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(applyService).not.toHaveBeenCalled();
    const env = { VALUE: "safe" };
    await machine.service!.apply({ ...plan, env, cwd: "." });
    const sent = applyService.mock.lastCall?.[1];
    expect(sent?.cwd).toBe(".");
    const checked = sent?.env;
    expect(checked).toEqual(env);
    expect(checked).not.toBe(env);
  } finally {
    await machine.stop();
  }
});

it.each([false, true])("closes the service log reader after stop and preserves a read failure (read = %s)", async (readAgain) => {
  const memory = createInMemoryAdapter();
  const close = vi.fn(async () => {
    if (readAgain) throw new RunFnError("TRANSFER_FAILED");
    return { done: true, value: undefined } as const;
  });
  const serviceStatus = async () => ({ state: "idle", bootId: "test-boot" }) as const;
  const run = runfn({ providers: [{
    ...memory, capabilities: { ...memory.capabilities, supervisedService: true },
    applyService: serviceStatus, serviceStatus,
    serviceLogs: () => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({ done: false, value: { cursor: "v1:0", text: "test log", timestamp: 1, stream: "stdout" } }) as const,
          return: close,
        };
      },
    }),
  }] });
  const machine = await run.machines.create(lifetime);
  const logs = machine.service!.logs()[Symbol.asyncIterator]();
  try {
    expect(await logs.next()).toMatchObject({ done: false, value: { text: "test log" } });
  } finally {
    await machine.stop();
  }
  if (readAgain) await expect(logs.next()).rejects.toMatchObject({ code: "MACHINE_LOST" });
  else await expect(logs.return!()).resolves.toMatchObject({ done: true });
  expect(close).toHaveBeenCalledOnce();
});

it.each(["return", "caller"] as const)("ends a quiet follow read on %s", async (end) => {
  const memory = createInMemoryAdapter();
  const caller = new AbortController();
  const close = vi.fn();
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const serviceStatus = async () => ({ state: "idle", bootId: "test-boot" }) as const;
  const run = runfn({ providers: [{
    ...memory, capabilities: { ...memory.capabilities, supervisedService: true },
    applyService: serviceStatus, serviceStatus,
    async *serviceLogs(_id, { signal } = {}) {
      try {
        await new Promise<void>(resolve => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
          reading();
        });
      } finally {
        close();
      }
    },
  }] });
  const machine = await run.machines.create(lifetime);
  const logs = machine.service!.logs({ follow: true, signal: caller.signal })[Symbol.asyncIterator]();
  const read = logs.next();
  await started;
  try {
    if (end === "caller") caller.abort();
    const finished = Promise.all([read, logs.return!()]);
    expect(await Promise.race([finished, setImmediate("still waiting")])).toEqual([
      { done: true, value: undefined }, { done: true, value: undefined },
    ]);
    expect(close).toHaveBeenCalledOnce();
    expect(caller.signal.aborted).toBe(end === "caller");
  } finally {
    caller.abort();
    await logs.return!();
    await machine.stop();
  }
});

it.each(["service status", "service apply", "workspace status", "workspace apply", "port address", "port headers"] as const)(
  "screens %s against credentials from both sides of the call", async (method) => {
    const oldKey = "test-before-preview-reply";
    const newKey = "test-after-preview-reply";
    let key = oldKey;
    const service = serviceAdapter(async function* () {});
    // Each call rotates at the provider boundary and returns the value selected by the test.
    let returned = oldKey;
    const rotated = <T>(value: T) => {
      key = newKey;
      return Promise.resolve(value);
    };
    const workspaceStatus = () => rotated({ digest: emptyWorkspace.digest, bootId: returned });
    const run = runfn({ providers: [{
      ...service, capabilities: { ...service.capabilities, portUrl: true, workspaceApply: true },
      get secrets() { return [key]; },
      serviceStatus: () => rotated({ ...ready, bootId: returned }),
      applyService: () => rotated({ ...ready, launchId: returned }),
      workspaceStatus, applyWorkspace: workspaceStatus,
      portUrl: () => rotated(method === "port address" ? { url: `https://fixture.example.test/${returned}`, public: false } :
        { url: "https://fixture.example.test/", public: false, headers: { "x-access": returned } }),
    }] });
    const machine = await run.machines.create(lifetime);
    try {
      const call = {
        "service status": () => machine.service!.status(), "service apply": () => machine.service!.apply(plan),
        "workspace status": () => machine.workspace!.status(), "workspace apply": () => machine.workspace!.apply(emptyWorkspace),
        "port address": () => machine.ports.url(3000), "port headers": () => machine.ports.url(3000),
      }[method];
      for (returned of [oldKey, newKey]) {
        key = oldKey;
        await expect(call()).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
      }
    } finally {
      await machine.stop();
    }
  },
);

it("keeps the log reader's starting credentials and checks each read for rotation", async () => {
  const start = "test-log-key-at-start";
  const before = "test-log-key-before-read";
  const after = "test-log-key-after-read";
  let key = start;
  const service = serviceAdapter(async function* () {
    key = after;
    yield log([start, before, after].join("\n") + "\n");
    yield log(start + "\n", "v1:1");
  });
  const run = runfn({ providers: [{ ...service, get secrets() { return [key]; } }] });
  const machine = await run.machines.create(lifetime);
  const logs = machine.service!.logs()[Symbol.asyncIterator]();
  key = before;
  try {
    await expect(logs.next()).resolves.toMatchObject({ value: { text: "[redacted]" } });
    await expect(logs.next()).resolves.toMatchObject({ value: { text: "[redacted]" } });
  } finally {
    await logs.return!();
    await machine.stop();
  }
});

it("screens the credential before and after an individual log read", async () => {
  const before = "test-log-key-before-single-read";
  const after = "test-log-key-after-single-read";
  let key = "test-log-initial-key";
  const service = serviceAdapter(async function* () {
    yield log("safe\n", "0");
    for (const value of [before, after]) {
      key = after;
      yield log(value + "\n");
    }
  });
  const run = runfn({ providers: [{ ...service, get secrets() { return [key]; } }] });
  const machine = await run.machines.create(lifetime);
  const logs = machine.service!.logs()[Symbol.asyncIterator]();
  try {
    await expect(logs.next()).resolves.toMatchObject({ value: { text: "safe\n" } });
    key = before;
    for (let index = 0; index < 2; index++) {
      await expect(logs.next()).resolves.toMatchObject({ value: { text: "[redacted]" } });
    }
  } finally {
    await logs.return!();
    await machine.stop();
  }
});

it("redacts long credential lines from logs while allowing PEM delimiters and short lines", async () => {
  const body = "test-multiline-credential-body";
  const short = "example";
  const delimiter = (edge: string) => ["-----", edge, " PRIVATE ", "KEY-----"].join("");
  const marker = delimiter("BEGIN");
  const secrets = [[marker, body, short, delimiter("END")].join("\n")];
  const service = serviceAdapter(async function* () {
    for (const text of [marker, short, body]) yield log(text + "\n");
  });
  const run = runfn({ providers: [{ ...service, secrets, serviceStatus: async () => ({ ...ready, bootId: body }) }] });
  const machine = await run.machines.create(lifetime);
  try {
    const text: string[] = [];
    for await (const entry of machine.service!.logs()) text.push(entry.text);
    expect(text).toEqual([marker + "\n", short + "\n", "[redacted]"]);
    await expect(machine.service!.status()).resolves.toMatchObject({ bootId: body });
  } finally {
    await machine.stop();
  }
});

it.each([
  ['test-"json-credential"', 'test-\\"json-credential\\"'],
  ['test-"café-🙂"', 'test-\\"caf\\u00e9-\\ud83d\\ude42\\"'],
  ['test-"café-🙂"', 'test-\\"caf\\u00E9-\\uD83D\\uDE42\\"'],
  ['test-"café-🙂"', 'test-\\u0022caf\\u00E9-\\uD83D\\uDE42\\u0022'],
  ["test-\x7f-fixture", "test-\\u007F-fixture"],
  ["test-json-fixture", "\\u0074est-j\\u0073on-fixtur\\u0065"],
  ["test-json-fixture", encodeURIComponent("\\u0074est-j\\u0073on-fixtur\\u0065")],
])("redacts the JSON spelling %s as %s in a complete log record", async (credential, spelling) => {
  const service = serviceAdapter(async function* () { yield log('{"field":"' + spelling + '"}\n'); });
  const run = runfn({ providers: [{ ...service, secrets: [credential] }] });
  const machine = await run.machines.create(lifetime);
  try {
    for await (const entry of machine.service!.logs()) expect(entry.text).toBe("[redacted]");
  } finally {
    await machine.stop();
  }
});

it("returns a quiet read through the adapter iterator's return exactly once", async () => {
  let read!: () => void;
  const started = new Promise<void>(resolve => { read = resolve; });
  let finish!: () => void;
  const pending = new Promise<IteratorResult<ServiceLog>>(resolve => {
    finish = () => resolve({ done: true, value: undefined });
  });
  const close = vi.fn(async () => {
    finish();
    return { done: true, value: undefined } as const;
  });
  const service = serviceAdapter(() => ({
    [Symbol.asyncIterator]: () => ({ next() { read(); return pending; }, return: close }),
  }));
  const machine = await runfn({ providers: [service] }).machines.create(lifetime);
  const logs = machine.service!.logs({ follow: true })[Symbol.asyncIterator]();
  const reading = logs.next();
  await started;
  try {
    const returned = logs.return!();
    expect(await Promise.race([Promise.all([reading, returned]), setImmediate("still waiting")])).toEqual([
      { done: true, value: undefined }, { done: true, value: undefined },
    ]);
    await logs.return!();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    finish();
    await logs.return!();
    await machine.stop();
  }
});

describe("adapter log records", () => {
  const oversize = "x".repeat(1_048_576);
  const output = { stdout: "first\n" + oversize + "discarded\nlast", stderr: "other stream\n" };
  const create = () => createInMemoryAdapter({ serviceOutput: output });
  const fixture = { serviceLogFixture: { request: plan, output } };

  it("provides whole lines, discards oversized tails, and resumes after a truncated record", async () => {
    const machine = await runfn({ providers: [create()] }).machines.create(lifetime);
    const service = machine.service!;
    expect(service).toBeDefined();
    try {
      await service.apply(plan);
      const logs = service.logs()[Symbol.asyncIterator]();
      await expect(logs.next()).resolves.toMatchObject({ value: { text: "first\n", stream: "stdout" } });
      const truncated = (await logs.next()).value as ServiceLog;
      expect(truncated).toMatchObject({ text: oversize, truncated: true });
      await logs.return!();
      const remaining: string[] = [];
      for await (const record of service.logs({ cursor: truncated.cursor })) remaining.push(record.stream + ":" + record.text);
      expect(remaining).toEqual(["stdout:last", "stderr:other stream\n"]);
    } finally {
      await machine.stop();
    }
  });

  it.each(["valid", "split", "unmarked", "remainder"])("checks adapter lines and truncation (%s)", async (shape) => {
    const adapter = shape === "valid" ? create() : serviceAdapter(async function* () {
      yield log(shape === "split" ? "fir" : "first\n");
      if (shape === "split") yield log("st\n", "1");
      yield { ...log(oversize, "2"), truncated: shape !== "unmarked" };
      if (shape === "remainder") yield log("discarded\n", "3");
      yield log("last", "4");
      yield { ...log("other stream\n", "5"), stream: "stderr" };
    });
    const result = await runAdapterSuite(adapter, fixture);
    if (shape === "valid") expect(result.passed).toContain("service log lines");
    else expect(result.failed).toEqual(["service log lines"]);
  });
});

it.each(["", "test:workspace", "test workspace", "x".repeat(129)])("rejects invalid workspace ID %j before dispatch", async (operationId) => {
  const memory = createInMemoryAdapter();
  const workspaceStatus = async () => ({ digest: "a".repeat(64), bootId: "test-boot" });
  const applyWorkspace = vi.fn(workspaceStatus);
  const run = runfn({ providers: [{
    ...memory, capabilities: { ...memory.capabilities, workspaceApply: true },
    applyWorkspace, workspaceStatus,
  }] });
  const machine = await run.machines.create(lifetime);
  try {
    await expect(machine.workspace!.apply({
      ...emptyWorkspace, operationId,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(applyWorkspace).not.toHaveBeenCalled();
  } finally {
    await machine.stop();
  }
});

it("exercises the declared optional capabilities in the shared suite and cleans up snapshots", async () => {
  const adapter = createInMemoryAdapter({ optionalFeatures: true });
  const result = await runAdapterSuite(adapter);
  expect(result.ok, result.failed.join(", ")).toBe(true);
  expect(result.passed).toEqual(expect.arrayContaining(["snapshot and restore", "delete snapshot", "pause and resume", "private port URL"]));
  expect(await adapter.list()).toEqual([]);
  expect(await adapter.listSnapshots?.({})).toEqual({ items: [] });
});

it.each([[true, false], [false, false], [true, true]])(
  "reconciles a lost snapshot by exact name and verifies cleanup (deleted = %s, unreadable = %s)", async (deleted, unreadable) => {
    const adapter = createInMemoryAdapter({ optionalFeatures: true });
    let exactName = "";
    const deleteSnapshot = vi.fn(deleted ? adapter.deleteSnapshot! : async () => {});
    const result = await runAdapterSuite({
      ...adapter,
      deleteSnapshot,
      async createSnapshot(id, { name }) {
        exactName = name;
        await adapter.createSnapshot!(id, { name });
        await adapter.createSnapshot!(id, { name: name + "-neighbor" });
        if (unreadable) return { id: "", name };
        throw new RunFnError("RESULT_UNKNOWN");
      },
    });
    expect(result.failed).toEqual(deleted
      ? ["snapshot and restore"]
      : ["snapshot and restore", "delete snapshot", "cleanup unresolved"]);
    expect(deleteSnapshot).toHaveBeenCalledOnce();
    const remaining = await runfn({ providers: [adapter] }).snapshots.list({ provider });
    expect(remaining.map(({ name }) => name).sort()).toEqual(deleted
      ? [exactName + "-neighbor"]
      : [exactName, exactName + "-neighbor"]);
  },
);

it("reports when the provided lifetime cannot exercise pause and resume", async () => {
  const memory = createInMemoryAdapter({ optionalFeatures: true });
  const pause = vi.fn(memory.pause!);
  const limits = { ...memory.limits, minPauseRemainingMs: memory.limits.maxLifeMs };
  const result = await runAdapterSuite({ ...memory, limits, pause }, { maxLifeMs: 30_000 });
  expect(result).toMatchObject({ ok: true, skipped: ["pause and resume: insufficient remaining lifetime"] });
  expect(result.passed).not.toContain("pause and resume");
  expect(pause).not.toHaveBeenCalled();
});
