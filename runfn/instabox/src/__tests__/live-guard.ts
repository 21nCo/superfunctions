import { RunFnError, type RunFnAdapter } from "@runfn/core";

export const MAX_LIFE_MS = 240_000;

export function guardLiveInstabox(real: RunFnAdapter, run: string, template?: string) {
  const label = { runfnLive: run };
  const attempts = new Set<string>();
  let activeKey: string | undefined;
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
    if ((await owned()).some(machine => machine.id === id)) {
      await real.stop(id);
      if (await real.get(id)) throw new RunFnError("STOP_FAILED");
      activeKey = undefined;
      uncertain = undefined;
    }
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
      for (const { id } of await owned()) await stop(id).catch((error: unknown) => failures.push(error));
      if ((await owned()).length) failures.push(new RunFnError("STOP_FAILED"));
      if (uncertain !== undefined) failures.push(new RunFnError("RESULT_UNKNOWN"));
      if (failures.length) throw new AggregateError(failures, "Instabox live test cleanup could not be confirmed.");
    },
  };
}
