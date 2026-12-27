import { describe, expect, it, vi } from "vitest";
import { createDatafnClient, createManagedDatafnClient, MemoryStorageAdapter } from "../index.js";

class FakeVisibility extends EventTarget {
  visibilityState: DocumentVisibilityState = "hidden";

  change(state: DocumentVisibilityState) {
    this.visibilityState = state;
    this.dispatchEvent(new Event("visibilitychange"));
  }
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(visibilitySource = new FakeVisibility()) {
  const requests = new Map<string, ReturnType<typeof deferred>>();
  const transport = vi.fn((client: string, _signal: AbortSignal) => {
    const request = deferred();
    requests.set(client, request);
    return request.promise;
  });
  const manager = createManagedDatafnClient({
    visibilitySource,
    create: (client: string) => ({
      client,
      reconcile: (signal) => transport(client, signal),
      prepareToRetire() {},
      dispose() {},
    }),
  });
  return { manager, visibilitySource, transport, requests };
}

describe("managed DataFn foreground catch-up", () => {
  it("shares one attempt for a visible burst and runs again for a later burst", async () => {
    const { manager, visibilitySource, transport, requests } = setup();
    const removeListener = vi.spyOn(visibilitySource, "removeEventListener");
    try {
      visibilitySource.change("visible");
      const active = await manager.transition("test-active");
      visibilitySource.change("hidden");
      await Promise.resolve();
      expect(transport).not.toHaveBeenCalled();

      visibilitySource.change("visible");
      await Promise.resolve();
      expect(transport).toHaveBeenCalledExactlyOnceWith("test-active", active?.signal);
      const catchUp = manager.foreground();
      visibilitySource.change("visible");
      expect(manager.foreground()).toBe(catchUp);
      requests.get("test-active")?.resolve();
      await expect(catchUp).resolves.toBe(active);
      expect(transport).toHaveBeenCalledTimes(1);

      visibilitySource.change("hidden");
      visibilitySource.change("visible");
      const next = manager.foreground();
      await Promise.resolve();
      expect(transport).toHaveBeenCalledTimes(2);
      requests.get("test-active")?.resolve();
      await expect(next).resolves.toBe(active);
    } finally {
      await manager.dispose();
    }
    expect(removeListener).toHaveBeenCalledExactlyOnceWith("visibilitychange", expect.any(Function));
    visibilitySource.change("visible");
    await expect(manager.foreground()).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "failure"] as const)("ignores stale %s across a transition", async (outcome) => {
    const { manager, visibilitySource, transport, requests } = setup();
    const listener = vi.fn();
    const reportError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const first = await manager.transition("test-first");
      manager.subscribe(listener);
      visibilitySource.change("visible");
      const stale = manager.foreground();
      await Promise.resolve();
      expect(transport).toHaveBeenCalledExactlyOnceWith("test-first", first?.signal);

      const active = await manager.transition("test-second");
      const fresh = manager.foreground();
      await Promise.resolve();
      expect(first?.signal.aborted).toBe(true);
      expect(transport).toHaveBeenLastCalledWith("test-second", active?.signal);
      listener.mockClear();

      const oldRequest = requests.get("test-first");
      if (outcome === "success") oldRequest?.resolve();
      else oldRequest?.reject(new Error("test stale transport failure"));
      await expect(stale).resolves.toBeUndefined();
      expect(listener).not.toHaveBeenCalled();
      expect(reportError).not.toHaveBeenCalled();
      expect(manager.getCurrent()).toBe(active);
      expect(manager.foreground()).toBe(fresh);

      requests.get("test-second")?.resolve();
      await expect(fresh).resolves.toBe(active);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      reportError.mockRestore();
      await manager.dispose();
    }
  });

  it.each(["success", "failure"] as const)("ignores stale %s after disposal", async (outcome) => {
    const started = setup();
    const queued = setup();
    const listener = vi.fn();
    const reportError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const active = await started.manager.transition("test-active");
      await queued.manager.transition("test-queued");
      started.manager.subscribe(listener);
      started.visibilitySource.change("visible");
      const running = started.manager.foreground();
      await Promise.resolve();
      const pending = queued.manager.foreground();

      await Promise.all([started.manager.dispose(), queued.manager.dispose()]);
      expect(active?.signal.aborted).toBe(true);
      expect(queued.transport).not.toHaveBeenCalled();
      await expect(pending).resolves.toBeUndefined();
      listener.mockClear();

      const request = started.requests.get("test-active");
      if (outcome === "success") request?.resolve();
      else request?.reject(new Error("test disposed transport failure"));
      await expect(running).resolves.toBeUndefined();
      expect(listener).not.toHaveBeenCalled();
      expect(reportError).not.toHaveBeenCalled();
      expect(started.manager.getCurrent()).toBeUndefined();
    } finally {
      reportError.mockRestore();
      await Promise.all([started.manager.dispose(), queued.manager.dispose()]);
    }
  });

  it("reports an active failure and allows another attempt", async () => {
    const { manager, visibilitySource, requests, transport } = setup();
    const reportError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const active = await manager.transition("test-active");
      visibilitySource.change("visible");
      const failed = manager.foreground();
      await Promise.resolve();
      const error = new Error("test active transport failure");
      requests.get("test-active")?.reject(error);
      await expect(failed).rejects.toBe(error);
      expect(reportError).toHaveBeenCalledExactlyOnceWith(
        "[datafn] Managed client foreground catch-up failed:", error,
      );

      const retry = manager.foreground();
      await Promise.resolve();
      requests.get("test-active")?.resolve();
      await expect(retry).resolves.toBe(active);
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      reportError.mockRestore();
      await manager.dispose();
    }
  });

  it("retires the adapter even when removing the visibility listener fails", async () => {
    const visibilitySource = new FakeVisibility();
    const error = new Error("test listener removal failure");
    const removeListener = vi.spyOn(visibilitySource, "removeEventListener").mockImplementationOnce(() => {
      throw error;
    });
    const prepareToRetire = vi.fn();
    const dispose = vi.fn();
    const manager = createManagedDatafnClient({
      visibilitySource,
      create: (client: string) => ({ client, prepareToRetire, dispose }),
    });
    await manager.transition("test-active");

    await expect(manager.dispose()).rejects.toBe(error);
    expect(manager.getCurrent()).toBeUndefined();
    expect(removeListener).toHaveBeenCalledTimes(1);
    expect(prepareToRetire).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);

    await expect(manager.dispose()).resolves.toBeUndefined();
    await manager.dispose();
    expect(removeListener).toHaveBeenCalledTimes(2);
    expect(prepareToRetire).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("reports both cleanup failures and retries listener removal without restarting teardown", async () => {
    const visibilitySource = new FakeVisibility();
    const removalError = new Error("test listener removal failure");
    const teardownError = new Error("test adapter teardown failure");
    const removeListener = vi.spyOn(visibilitySource, "removeEventListener").mockImplementationOnce(() => {
      throw removalError;
    });
    const prepareToRetire = vi.fn();
    const dispose = vi.fn().mockRejectedValue(teardownError);
    const manager = createManagedDatafnClient({
      visibilitySource,
      create: (client: string) => ({ client, prepareToRetire, dispose }),
    });
    await manager.transition("test-active");

    const failed = manager.dispose();
    await expect(failed).rejects.toBeInstanceOf(AggregateError);
    await expect(failed).rejects.toMatchObject({ errors: [removalError, teardownError] });

    const retry = manager.dispose();
    await expect(retry).rejects.toBe(teardownError);
    expect(manager.dispose()).toBe(retry);
    expect(removeListener).toHaveBeenCalledTimes(2);
    expect(prepareToRetire).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("runs the client's existing reconcile transport and hooks on visibility", async () => {
    const visibilitySource = new FakeVisibility();
    const reconcileFinished = deferred();
    const reconcile = vi.fn(async () => ({
      ok: true, result: { ok: true, counts: { tasks: 0 } },
    }));
    const unused = async () => { throw new Error("Unexpected transport call"); };
    const afterSync = vi.fn();
    const manager = createManagedDatafnClient({
      visibilitySource,
      create(clientId: string) {
        const client = createDatafnClient({
          clientId,
          schema: { resources: [{ name: "tasks", version: 1, fields: [] }] },
          storage: new MemoryStorageAdapter(["tasks"]),
          plugins: [{ name: "test-reconcile-hook", runsOn: ["client"], afterSync }],
          sync: {
            mode: "sync",
            offlinability: true,
            remoteAdapter: {
              reconcile, query: unused, mutation: unused, transact: unused,
              seed: unused, clone: unused, pull: unused, push: unused,
            },
          },
        });
        let catchUp: Promise<void> | undefined;
        return {
          client,
          reconcile: () => {
            const attempt = client.sync.reconcileNow();
            catchUp = attempt.then(reconcileFinished.resolve, reconcileFinished.reject);
            return attempt;
          },
          async prepareToRetire() {
            await catchUp;
            await client.flushAll();
          },
          dispose: () => client.destroy(),
        };
      },
    });
    try {
      const active = await manager.transition("test-active");
      visibilitySource.change("visible");
      await reconcileFinished.promise;
      expect(manager.getCurrent()).toBe(active);
      expect(reconcile).toHaveBeenCalledExactlyOnceWith({
        clientId: "test-active", resources: expect.arrayContaining(["tasks"]), includeJoins: true,
      });
      expect(afterSync).toHaveBeenCalledExactlyOnceWith(
        expect.anything(), "reconcile", expect.anything(), expect.objectContaining({ reclonedResources: [] }),
      );
    } finally {
      await manager.dispose();
    }
  });
});
