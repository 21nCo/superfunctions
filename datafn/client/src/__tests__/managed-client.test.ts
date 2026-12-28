import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDatafnClient,
  createManagedDatafnClient,
  IndexedDbStorageAdapter,
} from "../index.js";

if (typeof indexedDB === "undefined") {
  const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
  Object.assign(globalThis, { indexedDB, IDBKeyRange });
}

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

function adapter(client: string, prepareToRetire = vi.fn(async () => {})) {
  return { client, prepareToRetire, dispose: vi.fn(async () => {}) };
}

describe("managed DataFn client lifecycle", () => {
  it("publishes only the latest client, after serialized retirement", async () => {
    const started = gate();
    const ready = gate();
    const old = adapter("test-old");
    const delayed = adapter("test-delayed");
    const latest = adapter("test-latest");
    const create = vi.fn(async (context: string) => {
      if (context === delayed.client) {
        started.open();
        await ready.wait;
        return delayed;
      }
      return context === old.client ? old : latest;
    });
    const manager = createManagedDatafnClient({ create });
    const published: Array<string | undefined> = [];
    manager.subscribe(() => published.push(manager.getCurrent()?.client));
    const first = await manager.transition(old.client);
    const transition = manager.transition(delayed.client);
    expect(first?.signal.aborted).toBe(true);
    expect(manager.getCurrent()).toBeUndefined();
    await started.wait;
    expect(old.dispose).toHaveBeenCalledTimes(1);

    const skipped = manager.transition("test-skipped");
    const finish = manager.transition(latest.client);
    expect(create).toHaveBeenCalledTimes(2);
    ready.open();
    await expect(transition).resolves.toBeUndefined();
    await expect(skipped).resolves.toBeUndefined();
    await expect(finish).resolves.toMatchObject({ client: latest.client });
    expect(delayed.prepareToRetire).toHaveBeenCalledTimes(1);
    expect(delayed.dispose).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(3);
    expect(published).toEqual([old.client, undefined, latest.client]);
    await manager.dispose();
  });

  it("shares disposal while a transition is preparing and never exposes its result", async () => {
    const started = gate();
    const ready = gate();
    const pending = adapter("test-pending");
    const manager = createManagedDatafnClient({
      async create(_context: string) {
        started.open();
        await ready.wait;
        return pending;
      },
    });
    const observe = vi.fn();
    manager.subscribe(observe);

    const transition = manager.transition(pending.client);
    await started.wait;
    const dispose = manager.dispose();
    expect(manager.dispose()).toBe(dispose);
    await expect(manager.transition("test-next")).rejects.toThrow("disposed");
    ready.open();
    await expect(transition).resolves.toBeUndefined();
    await dispose;
    await manager.dispose();
    expect(pending.dispose).toHaveBeenCalledTimes(1);
    expect(observe).not.toHaveBeenCalled();
  });

  it("retries failed retirement preparation without republishing the old client", async () => {
    const resource = adapter("test-client");
    resource.prepareToRetire.mockRejectedValueOnce(new Error("test durability failure"));
    const manager = createManagedDatafnClient({ create: (_context: string) => resource });
    const current = await manager.transition(resource.client);
    await expect(manager.dispose()).rejects.toThrow("test durability failure");
    expect(current?.signal.aborted).toBe(true);
    expect(manager.getCurrent()).toBeUndefined();
    expect(resource.dispose).not.toHaveBeenCalled();
    await manager.dispose();
    expect(resource.prepareToRetire).toHaveBeenCalledTimes(2);
    expect(resource.dispose).toHaveBeenCalledTimes(1);
  });

  it("reports a teardown failure without repeating teardown or starting another client", async () => {
    const resource = adapter("test-client");
    resource.dispose.mockRejectedValue(new Error("test teardown failure"));
    const create = vi.fn((_context: string) => resource);
    const manager = createManagedDatafnClient({ create });
    await manager.transition(resource.client);
    await expect(manager.transition("test-next")).rejects.toThrow("test teardown failure");
    await expect(manager.dispose()).rejects.toThrow("test teardown failure");
    expect(manager.getCurrent()).toBeUndefined();
    expect(create).toHaveBeenCalledTimes(1);
    expect(resource.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["synchronously", "in a microtask"])("fences a completion when a listener switches %s", async (timing) => {
    const manager = createManagedDatafnClient({ create: (context: string) => adapter(context) });
    const switched = gate();
    function switchClient() {
      void manager.transition("test-second").then(switched.open);
    }
    manager.subscribe(() => {
      if (manager.getCurrent()?.client === "test-first") {
        if (timing === "synchronously") switchClient();
        else queueMicrotask(switchClient);
      }
    });
    const observed: Array<string | undefined> = [];
    manager.subscribe(() => observed.push(manager.getCurrent()?.client));
    await expect(manager.transition("test-first")).resolves.toBeUndefined();
    await switched.wait;
    expect(manager.getCurrent()?.client).toBe("test-second");
    expect(observed).toEqual(timing === "synchronously"
      ? [undefined, "test-second"]
      : ["test-first", undefined, "test-second"]);
    await manager.transition(null);
    expect(manager.getCurrent()).toBeUndefined();
    await manager.dispose();
  });

  it.each([
    { asyncFailure: false, loggerThrows: false },
    { asyncFailure: true, loggerThrows: false },
    { asyncFailure: false, loggerThrows: true },
    { asyncFailure: true, loggerThrows: true },
  ])("reports subscriber failures without interrupting notification (async: $asyncFailure, logger throws: $loggerThrows)", async ({ asyncFailure, loggerThrows }) => {
    const manager = createManagedDatafnClient({ create: (context: string) => adapter(context) });
    const error = new Error("test subscriber failure");
    const logError = vi.spyOn(console, "error").mockImplementation(() => {
      if (loggerThrows) throw new Error("test logger failure");
    });
    const fail = () => { throw error; };
    const unsubscribe = manager.subscribe(asyncFailure ? async () => fail() : fail);
    const observe = vi.fn(() => manager.getCurrent()?.client);
    manager.subscribe(observe);

    try {
      await expect(manager.transition("test-client")).resolves.toMatchObject({ client: "test-client" });
      expect(logError).toHaveBeenCalledExactlyOnceWith("[datafn] Managed client listener failed:", error);
      expect(observe).toHaveReturnedWith("test-client");
    } finally {
      unsubscribe();
      logError.mockRestore();
      await manager.dispose();
    }
  });

  it("notifies subscribers of withdrawal when an abort handler disposes the manager", async () => {
    const resource = adapter("test-first");
    const create = vi.fn((_context: string) => resource);
    const manager = createManagedDatafnClient({ create });
    const first = await manager.transition(resource.client);
    if (!first) throw new Error("Expected an active test client");

    let disposal: Promise<void> | undefined;
    first.signal.addEventListener("abort", () => { disposal = manager.dispose(); }, { once: true });
    const observations: unknown[] = [];
    manager.subscribe(() => observations.push([manager.getCurrent(), first.signal.aborted]));

    const transition = manager.transition("test-second");
    expect(disposal).toBeDefined();
    expect(observations).toEqual([[undefined, true]]);
    await expect(transition).resolves.toBeUndefined();
    await disposal;
    expect(create).toHaveBeenCalledTimes(1);
    expect(resource.dispose).toHaveBeenCalledTimes(1);
  });

  it("never publishes an adapter whose client getter disposes the manager", async () => {
    const revoke = vi.fn();
    const resource = {
      ...adapter("test-client"),
      get client() {
        revoke();
        return "test-client";
      },
    };
    const manager = createManagedDatafnClient({ create: (_context: string) => resource });
    revoke.mockImplementation(() => { void manager.dispose(); });
    const observe = vi.fn();
    manager.subscribe(observe);

    await expect(manager.transition("test-client")).resolves.toBeUndefined();
    await manager.dispose();
    expect(manager.getCurrent()).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
    expect(resource.prepareToRetire).toHaveBeenCalledTimes(1);
    expect(resource.dispose).toHaveBeenCalledTimes(1);
  });

  it("aborts a failed creation and allows a later transition", async () => {
    const error = new Error("test creation failure");
    const create = vi.fn(async (context: string, _signal: AbortSignal) => adapter(context));
    create.mockRejectedValueOnce(error);
    const manager = createManagedDatafnClient({ create });

    await expect(manager.transition("test-failed")).rejects.toBe(error);
    expect(create.mock.calls[0]?.[1].aborted).toBe(true);
    expect(manager.getCurrent()).toBeUndefined();

    const generation = await manager.transition("test-recovered");
    expect(generation?.client).toBe("test-recovered");
    expect(generation?.signal.aborted).toBe(false);
    expect(manager.getCurrent()).toBe(generation);
    await manager.dispose();
  });

  it.each([false, true])("retires a throwing client getter (preparation fails: %s)", async (preparationFails) => {
    const getterError = new Error("test client getter failure");
    const preparationError = new Error("test durability failure");
    const resource = {
      ...adapter("test-client"),
      get client(): string {
        throw getterError;
      },
    };
    if (preparationFails) resource.prepareToRetire.mockRejectedValueOnce(preparationError);
    const create = vi.fn((_context: string, _signal: AbortSignal) => resource);
    const manager = createManagedDatafnClient({ create });
    const observe = vi.fn();
    manager.subscribe(observe);

    await expect(manager.transition("test-client")).rejects.toBe(preparationFails ? preparationError : getterError);
    expect(create.mock.calls[0]?.[1].aborted).toBe(true);
    expect(manager.getCurrent()).toBeUndefined();
    expect(observe).not.toHaveBeenCalled();
    expect(resource.prepareToRetire).toHaveBeenCalledTimes(1);
    expect(resource.dispose).toHaveBeenCalledTimes(preparationFails ? 0 : 1);

    await manager.dispose();
    expect(resource.prepareToRetire).toHaveBeenCalledTimes(preparationFails ? 2 : 1);
    expect(resource.dispose).toHaveBeenCalledTimes(1);
  });
});

const schema = {
  resources: [{
    name: "tasks",
    version: 1,
    fields: [{ name: "title", type: "string" as const, required: false }],
  }],
};
const databasePrefix = "test-managed-datafn";
const databaseNames = new Set<string>();
const stores: IndexedDbStorageAdapter[] = [];

function openStore(account: string) {
  const storage = IndexedDbStorageAdapter.createForNamespace(databasePrefix, account, undefined, schema);
  stores.push(storage);
  databaseNames.add(storage.dbName);
  return storage;
}

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  for (const name of databaseNames) {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Test database still open"));
    });
  }
  databaseNames.clear();
});

it("keeps an offline write under its original account across a failed drain and mode switch", async () => {
  type Context = Readonly<{ account: string; mode: "sync" | "local-only" }>;
  const push = vi.fn(async (_payload: unknown) => { throw new Error("test transport offline"); });
  const unsupported = async () => { throw new Error("Unexpected test transport call"); };
  const remoteAdapter = {
    push, query: unsupported, mutation: unsupported, transact: unsupported,
    seed: unsupported, clone: unsupported, pull: unsupported, reconcile: unsupported,
  };
  let preserve = false;
  const disposals = vi.fn();
  const manager = createManagedDatafnClient({
    async create({ account, mode }: Context) {
      if (account !== "test-alice" && account !== "test-bob") throw new Error("test unauthorized account");
      const storage = openStore(account);
      await storage.setHydrationState("tasks", "hydrating");
      await storage.setHydrationState("tasks", "ready");
      const client = createDatafnClient({
        schema, storage, clientId: account, namespace: account,
        sync: { mode, offlinability: true, remoteAdapter, pushInterval: 60_000 },
      });
      return {
        client,
        async prepareToRetire() {
          await client.flushAll();
          const pending = await storage.changelogList({ includeDeferred: true });
          if (pending.length && !preserve) await client.sync.push({ mutations: pending.map((entry) => entry.mutation) });
        },
        async dispose() {
          disposals(account, mode);
          await client.destroy();
        },
      };
    },
  });
  const alice = { account: "test-alice", mode: "sync" } as const;
  const bob = { account: "test-bob", mode: "local-only" } as const;
  const generation = await manager.transition(alice);
  if (!generation) throw new Error("Expected an active test client");
  await generation.client.mutate({
    resource: "tasks", version: 1, operation: "insert", id: "task:1",
    record: { title: "Test offline draft" }, mutationId: "test-alice-edit",
  });

  await expect(manager.transition(bob)).rejects.toThrow("test transport offline");
  expect(push).toHaveBeenCalledWith({
    mutations: [expect.objectContaining({ mutationId: "test-alice-edit" })],
  });
  expect(manager.getCurrent()).toBeUndefined();
  expect(generation.signal.aborted).toBe(true);
  expect(disposals).not.toHaveBeenCalled();
  await expect(IndexedDbStorageAdapter.probeNamespace(databasePrefix, bob.account)).resolves.toBe("absent");

  // The trusted host can now confirm that the pending work is durably stored.
  preserve = true;
  const aliceLocal = { ...alice, mode: "local-only" } as const;
  await expect(manager.transition(aliceLocal)).resolves.toBeDefined();
  expect(disposals.mock.calls).toEqual([[alice.account, alice.mode]]);
  await expect(manager.transition(bob)).resolves.toBeDefined();
  expect(disposals.mock.calls).toEqual([[alice.account, alice.mode], [aliceLocal.account, aliceLocal.mode]]);
  const bobStorage = openStore(bob.account);
  await expect(bobStorage.getRecord("tasks", "task:1")).resolves.toBeNull();
  await expect(bobStorage.changelogList({ includeDeferred: true })).resolves.toEqual([]);
  const aliceStorage = openStore(alice.account);
  await expect(aliceStorage.getRecord("tasks", "task:1")).resolves.toMatchObject({ title: "Test offline draft" });
  await expect(aliceStorage.changelogList({ includeDeferred: true })).resolves.toEqual([
    expect.objectContaining({ mutationId: "test-alice-edit" }),
  ]);

  await expect(manager.transition({ ...bob, account: "test-unauthorized" })).rejects.toThrow("unauthorized");
  expect(manager.getCurrent()).toBeUndefined();
  await expect(IndexedDbStorageAdapter.probeNamespace(databasePrefix, "test-unauthorized")).resolves.toBe("absent");
  await manager.dispose();
  expect(disposals.mock.calls).toEqual([
    [alice.account, alice.mode], [aliceLocal.account, aliceLocal.mode], [bob.account, bob.mode],
  ]);
});
