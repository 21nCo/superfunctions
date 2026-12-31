import { types } from "node:util";
import { RunFnError, type RunFnAdapter } from "@runfn/core";
import type { E2BSandbox } from "../sdk.js";

export const LIFE = 5 * 60_000;
const MAX_LIFE = 75 * 60_000;
export const LIVE_LABEL = "runfnLive";
const READBACK_MS = 10_000;

export function guardE2BKill(provider: E2BSandbox, run: string): E2BSandbox {
  return {
    ...provider,
    async kill(id, request) {
      const info = await provider.getInfo(id);
      if (info?.sandboxId !== id || info.metadata[LIVE_LABEL] !== run) throw new RunFnError("STOP_FAILED");
      return provider.kill(id, request);
    },
  };
}

export function guardLiveE2B(real: RunFnAdapter, sdk: E2BSandbox, run: string, maxLifeMs = LIFE) {
  if (!Number.isSafeInteger(maxLifeMs) || maxLifeMs <= 0 || maxLifeMs > MAX_LIFE) {
    throw new RunFnError("INVALID_INPUT");
  }
  const operations = new Set<string>();
  const createdIds = new Set<string>();
  const pendingMachines = new Set<string>();
  const names = new Set<string>();
  const ambiguousSnapshots = new Set<string>();
  const acknowledgedSnapshots = new Map<string, string>();
  const deletedSnapshots = new Set<string>();
  const stopped = new Set<string>();
  let queue = Promise.resolve();
  let closing = false;
  let refused: unknown;

  function serial<T>(action: () => Promise<T>) {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function ownedMachines() {
    // Adapter.list hides expired machines. Cleanup needs the provider's listing.
    const pages = sdk.list({ query: { metadata: { [LIVE_LABEL]: run } } });
    const ids = new Set<string>();
    const cursors = new Set<string>();
    while (pages.hasNext) {
      for (const item of await pages.nextItems()) {
        if (item.metadata[LIVE_LABEL] === run) ids.add(item.sandboxId);
      }
      const cursor = pages.nextToken;
      if (cursor && cursors.has(cursor)) throw new RunFnError("PROVIDER_UNAVAILABLE");
      if (cursor) cursors.add(cursor);
    }
    return ids;
  }

  async function snapshotIds(name: string) {
    const ids = new Set<string>();
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const page = await real.listSnapshots!({ prefix: name, cursor });
      for (const item of page.items) if (item.name === name) ids.add(item.id);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new RunFnError("PROVIDER_UNAVAILABLE");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return ids;
  }

  async function stop(id: string) {
    if (stopped.has(id)) return;
    const info = await sdk.getInfo(id);
    if (info?.sandboxId !== id || info.metadata[LIVE_LABEL] !== run) return;
    await real.stop(id);
    stopped.add(id);
  }

  const adapter: RunFnAdapter = {
    ...real,
    get secrets() { return real.secrets; },
    create: (options, signal) => serial(async () => {
      if (closing) throw new RunFnError("ABORTED");
      if (refused) throw refused;
      if (options.maxLifeMs > maxLifeMs) throw new RunFnError("INVALID_INPUT");
      // Keep a slot even if we cannot tell whether this operation allocated.
      if (!operations.has(options.idempotencyKey) && operations.size >= 2) throw new RunFnError("UNSUPPORTED");
      operations.add(options.idempotencyKey);
      try {
        const machine = await real.create({ ...options, metadata: { ...options.metadata, [LIVE_LABEL]: run } }, signal);
        createdIds.add(machine.id);
        return machine;
      } catch (error) {
        if (!(error instanceof RunFnError) || error.code !== "RESULT_UNKNOWN") refused = error;
        throw error;
      }
    }),
    stop: (id) => serial(async () => { await stop(id); }),
    createSnapshot: (id, options) => serial(async () => {
      if (closing) throw new RunFnError("ABORTED");
      const info = await sdk.getInfo(id);
      if (!/^runfn-suite-[a-f\d-]{36}$/.test(options.name) ||
          info?.sandboxId !== id || info.metadata[LIVE_LABEL] !== run ||
          names.has(options.name) || (await snapshotIds(options.name)).size) throw new RunFnError("INVALID_INPUT");
      names.add(options.name);
      try {
        const snapshot = await real.createSnapshot!(id, options);
        acknowledgedSnapshots.set(options.name, snapshot.id);
        return snapshot;
      } catch (error) {
        if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN") ambiguousSnapshots.add(options.name);
        else names.delete(options.name);
        throw error;
      }
    }),
    deleteSnapshot: (id) => serial(async () => {
      for (const [name, acknowledged] of acknowledgedSnapshots) {
        if (acknowledged !== id) continue;
        const matches = await snapshotIds(name);
        if (matches.size === 1 && matches.has(id)) {
          await real.deleteSnapshot!(id);
          ambiguousSnapshots.delete(name);
          deletedSnapshots.add(name);
          return;
        }
        if (matches.size === 0 && deletedSnapshots.has(name)) return;
        throw new RunFnError("RESULT_UNKNOWN");
      }
    }),
  };
  Object.defineProperty(adapter, "secrets", { enumerable: false });
  return {
    adapter,
    ownedMachines,
    rememberMachine: (id: string) => { createdIds.add(id); },
    pendingMachines: () => [...pendingMachines],
    refusal: () => refused,
    async cleanup({ verifyRun = false, watchForLateStart = false } = {}) {
      closing = true;
      await queue;
      const failures: RunFnError[] = [];
      async function record(action: () => Promise<void>) {
        try { await action(); }
        catch (error) {
          const code = typeof error === "object" && error !== null && !types.isProxy(error)
            ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
          failures.push(new RunFnError(code));
        }
      }
      const ids = new Set(createdIds);
      for (const id of ids) pendingMachines.add(id);
      if (verifyRun) await Promise.allSettled([...ids].map(stop));
      await record(async () => {
        for (const id of await ownedMachines()) {
          ids.add(id);
          pendingMachines.add(id);
        }
      });
      await Promise.allSettled([...ids].map(stop));
      for (const name of names) {
        await record(async () => {
          // A name alone cannot distinguish a concurrent creator's snapshot.
          if (ambiguousSnapshots.has(name)) throw new RunFnError("RESULT_UNKNOWN");
          const matches = await snapshotIds(name);
          const acknowledged = acknowledgedSnapshots.get(name);
          if (acknowledged !== undefined && !matches.has(acknowledged) &&
              (matches.size > 0 || !deletedSnapshots.has(name))) {
            throw new RunFnError("RESULT_UNKNOWN");
          }
          if (matches.size > 1) throw new RunFnError("RESULT_UNKNOWN");
          if (acknowledged !== undefined && matches.has(acknowledged) && !deletedSnapshots.has(name)) {
            await real.deleteSnapshot!(acknowledged);
            deletedSnapshots.add(name);
          }
        });
      }
      await record(async () => {
        let waiting = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const observeUntil = Date.now() + (watchForLateStart ? READBACK_MS - 1_000 : 0);
        const timeout = new Promise<false>(resolve => { timer = setTimeout(resolve, READBACK_MS, false); });
        async function waitForEmptyList() {
          while (waiting) {
            const listed = await ownedMachines();
            if (!waiting) return false;
            for (const id of listed) {
              ids.add(id);
              pendingMachines.add(id);
            }
            const pending = new Set([...ids].filter(id => !stopped.has(id)));
            if (verifyRun) {
              // A known machine can already be gone because its lease ended.
              // Confirm absence by ID as well as by listing.
              const unlisted = [...ids].filter(id => !listed.has(id));
              const details = await Promise.allSettled(unlisted.map(id => sdk.getInfo(id)));
              if (!waiting) return false;
              for (const [index, result] of details.entries()) {
                const id = unlisted[index];
                if (result.status === "fulfilled" && result.value === null) pending.delete(id);
                else pending.add(id);
              }
            }
            pendingMachines.clear();
            for (const id of listed) pendingMachines.add(id);
            for (const id of pending) pendingMachines.add(id);
            if (!pendingMachines.size && Date.now() >= observeUntil) return true;
            await Promise.allSettled([...pendingMachines].map(stop));
            if (waiting) await new Promise(resolve => setTimeout(resolve, 250));
          }
          return false;
        }
        const empty = await Promise.race([timeout, waitForEmptyList()]).finally(() => {
          waiting = false;
          clearTimeout(timer);
        });
        if (!empty) throw new RunFnError("STOP_FAILED");
        if (watchForLateStart && !ids.size) throw new RunFnError("RESULT_UNKNOWN");
      });
      for (const name of names) await record(async () => {
        if (ambiguousSnapshots.has(name)) return;
        if ((await snapshotIds(name)).size) throw new RunFnError("RESULT_UNKNOWN");
        if (deletedSnapshots.has(name)) acknowledgedSnapshots.delete(name);
      });
      if (verifyRun && !names.has(`runfn-suite-${run}`)) await record(async () => {
        if ((await snapshotIds(`runfn-suite-${run}`)).size) throw new RunFnError("RESULT_UNKNOWN");
      });
      if (failures.length) {
        const ids = [...acknowledgedSnapshots.values()];
        const detail = ids.length ? ` Unconfirmed snapshot IDs: ${ids.join(", ")}.` : "";
        throw new AggregateError(failures, "E2B live test cleanup could not be confirmed." + detail);
      }
    },
  };
}
