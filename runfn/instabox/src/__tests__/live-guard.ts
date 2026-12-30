import { RunFnError, type RunFnAdapter } from "@runfn/core";
import { connect, getMachine, record } from "../http.js";

export const MAX_LIFE_MS = 240_000;
const READBACK_MS = 10_000;

export function guardLiveInstabox(real: RunFnAdapter, run: string, connection: Parameters<typeof connect>[0], template?: string) {
  const api = connect(connection);
  const label = { runfnLive: run };
  const attempts = new Set<string>();
  const knownIds = new Set<string>();
  let knownBeforeCreate = new Set<string>();
  let activeKey: string | undefined;
  let activeId: string | undefined;
  let uncertain: string | undefined;
  let queue = Promise.resolve();
  let closing = false;
  let refused: unknown;

  function serial<T>(action: () => Promise<T>) {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }

  async function owned() {
    return (await real.list(label)).filter(({ metadata }) => metadata?.runfnLive === run);
  }

  function details(id: string, signal = AbortSignal.timeout(READBACK_MS)) {
    return getMachine(api, id, signal);
  }

  function clearActive(id: string) {
    if (activeId !== id) return;
    activeId = undefined;
    activeKey = undefined;
    uncertain = undefined;
  }

  async function stop(id: string, foreign?: Set<string>) {
    const current = await details(id);
    if (current && record(current.metadata).runfnLive !== run) {
      foreign?.add(id);
      if (knownIds.has(id)) throw new RunFnError("STOP_FAILED");
      return;
    }
    if (current && current.state !== "deleted") {
      await real.stop(id);
      const remaining = await details(id);
      if (remaining && remaining.state !== "deleted") throw new RunFnError("STOP_FAILED");
    }
    clearActive(id);
  }

  async function verifyGone(ids: Set<string>) {
    if (ids.size === 0) return true;
    const pending = new Set(ids);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, READBACK_MS);
    });
    async function readBack() {
      while (pending.size && !controller.signal.aborted) {
        await Promise.allSettled([...pending].map(async id => {
          const current = await details(id, controller.signal);
          if (!current || current.state === "deleted") {
            pending.delete(id);
            clearActive(id);
          }
        }));
        if (pending.size && !controller.signal.aborted) await new Promise(resolve => setTimeout(resolve, 250));
      }
      return pending.size === 0;
    }
    return Promise.race([timeout, readBack()]).finally(() => clearTimeout(timer));
  }

  const adapter: RunFnAdapter = {
    ...real,
    get secrets() { return real.secrets; },
    create: (input, signal) => serial(async () => {
      if (closing) throw new RunFnError("ABORTED");
      if (refused) throw refused;
      if (input.maxLifeMs > MAX_LIFE_MS) throw new RunFnError("INVALID_INPUT");
      const key = input.idempotencyKey;
      if (activeKey !== key) {
        if (activeKey !== undefined || attempts.has(key) || attempts.size >= 2 || (await owned()).length) {
          throw new RunFnError("UNSUPPORTED");
        }
        activeKey = key;
        knownBeforeCreate = new Set(knownIds);
        attempts.add(key);
      }
      try {
        const machine = await real.create({
          ...input, ...(template && { template }), metadata: { ...input.metadata, ...label },
        }, signal);
        if (machine.metadata?.runfnLive !== run) throw new RunFnError("RESULT_UNKNOWN");
        knownIds.add(machine.id);
        activeId = machine.id;
        uncertain = undefined;
        return machine;
      } catch (error) {
        if (error instanceof RunFnError && error.code === "RESULT_UNKNOWN") uncertain = key;
        else refused = error;
        throw error;
      }
    }),
    stop: (id) => serial(() => stop(id)),
  };
  Object.defineProperty(adapter, "secrets", { enumerable: false });
  return {
    adapter,
    owned,
    rememberMachine: (id: string) => { knownIds.add(id); },
    refusal: () => refused,
    async cleanup({ immediate = false, watchForLateStart = false } = {}) {
      closing = true;
      if (!immediate) await queue;
      const failures: RunFnError[] = [];
      const observed = new Set<string>();
      const foreign = new Set<string>();
      const ids = new Set(knownIds);
      const watch = watchForLateStart || uncertain !== undefined;
      const observeUntil = Date.now() + (watch ? READBACK_MS : 0);
      const appeared = (id: string) => !knownBeforeCreate.has(id) && !foreign.has(id);

      async function readOwned() {
        try {
          const listed = await owned();
          for (const { id } of listed) {
            observed.add(id);
            ids.add(id);
          }
          return listed;
        } catch {
          failures.push(new RunFnError("STOP_FAILED"));
          return [];
        } finally {
          for (const id of knownIds) ids.add(id);
        }
      }

      do {
        await readOwned();
        if ([...ids].some(appeared) || Date.now() >= observeUntil) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      } while (Date.now() < observeUntil);

      async function stopAndVerify(targets: Set<string>) {
        await Promise.allSettled([...targets].map(id => stop(id, foreign)));
        return verifyGone(targets);
      }

      const first = new Set(ids);
      let gone = await stopAndVerify(first);
      let remaining = await readOwned();
      const late = new Set([...ids].filter(id => !first.has(id)));
      if (late.size) {
        gone = await stopAndVerify(late) && gone;
        remaining = await readOwned();
      }
      if (remaining.length || !gone) failures.push(new RunFnError("STOP_FAILED"));
      if (gone && uncertain !== undefined && [...observed].some(appeared)) {
        activeKey = undefined;
        activeId = undefined;
        uncertain = undefined;
      }
      if (uncertain !== undefined || (watch && ![...ids].some(appeared))) {
        failures.push(new RunFnError("RESULT_UNKNOWN"));
      }
      if (failures.length) throw new AggregateError(failures, "Instabox live test cleanup could not be confirmed.");
    },
  };
}
