import { RunFnError, type RunFnAdapter } from "@runfn/core";
import { connect, getMachine, record } from "../http.js";

export const MAX_LIFE_MS = 240_000;

export function guardLiveInstabox(real: RunFnAdapter, run: string, connection: Parameters<typeof connect>[0], template?: string) {
  const api = connect(connection);
  const label = { runfnLive: run };
  const attempts = new Set<string>();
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

  async function stop(id: string) {
    const details = () => getMachine(api, id, AbortSignal.timeout(10_000));
    const current = await details();
    if (current && record(current.metadata).runfnLive === run) {
      if (current.state !== "deleted") {
        await real.stop(id);
        const remaining = await details();
        if (remaining && remaining.state !== "deleted") throw new RunFnError("STOP_FAILED");
      }
      activeId = undefined;
      activeKey = undefined;
      uncertain = undefined;
    } else if (activeId === id) throw new RunFnError("STOP_FAILED");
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
        attempts.add(key);
      }
      try {
        const machine = await real.create({
          ...input, ...(template && { template }), metadata: { ...input.metadata, ...label },
        }, signal);
        if (machine.metadata?.runfnLive !== run) throw new RunFnError("RESULT_UNKNOWN");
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
    refusal: () => refused,
    async cleanup() {
      closing = true;
      await queue;
      const failures: unknown[] = [];
      const ids = new Set((await owned()).map(({ id }) => id));
      if (activeId !== undefined) ids.add(activeId);
      for (const id of ids) await stop(id).catch(() => failures.push(new RunFnError("STOP_FAILED")));
      if ((await owned()).length) failures.push(new RunFnError("STOP_FAILED"));
      if (uncertain !== undefined) failures.push(new RunFnError("RESULT_UNKNOWN"));
      if (failures.length) throw new AggregateError(failures, "Instabox live test cleanup could not be confirmed.");
    },
  };
}
