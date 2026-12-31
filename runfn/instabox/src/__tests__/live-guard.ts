import { RunFnError, type RunFnAdapter } from "@runfn/core";
import { connect, getMachine, record } from "../http.js";

export const MAX_LIFE_MS = 240_000;
export const CLEANUP_CONFIRM_MS = 45_000;
const DETAIL_TIMEOUT_MS = 10_000;

export type TrackedCreate = {
  id: string;
  wait: (signal: AbortSignal) => Promise<unknown>;
  requestedAt: number;
  deleteAt?: number | null;
};

export function guardLiveInstabox(real: RunFnAdapter, run: string, connection: Parameters<typeof connect>[0], template?: string) {
  const api = connect(connection);
  const label = { runfnLive: run };
  const attempts = new Set<string>();
  const knownIds = new Set<string>();
  let knownBeforeCreate = new Set<string>();
  let activeKey: string | undefined;
  let activeId: string | undefined;
  let trackedCreate: TrackedCreate | undefined;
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

  function details(id: string, signal = AbortSignal.timeout(DETAIL_TIMEOUT_MS)) {
    return getMachine(api, id, signal);
  }

  function clearActive(id: string) {
    if (activeId !== id) return;
    activeId = undefined;
    activeKey = undefined;
    uncertain = undefined;
  }

  async function stop(id: string, foreign?: Set<string>, signal?: AbortSignal, absentIds?: Set<string>) {
    const previouslyAbsent = absentIds?.delete(id);
    const current = await details(id, signal);
    if (!current && absentIds && !previouslyAbsent) {
      absentIds.add(id);
      return false;
    }
    if (current && record(current.metadata).runfnLive !== run) {
      foreign?.add(id);
      if (knownIds.has(id)) throw new RunFnError("STOP_FAILED");
      return false;
    }
    if (current && trackedCreate?.id === id) {
      const deleteAt = Date.parse(String(current.deleteAt));
      if (current.deleteAt === null || Number.isFinite(deleteAt)) {
        trackedCreate.deleteAt = current.deleteAt === null ? null : deleteAt;
      }
    }
    if (current && current.state !== "deleted") {
      signal?.throwIfAborted();
      await real.stop(id);
      signal?.throwIfAborted();
      const remaining = await details(id, signal);
      if (remaining && remaining.state !== "deleted") throw new RunFnError("STOP_FAILED");
    }
    clearActive(id);
    absentIds?.add(id);
    return true;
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
    stop: (id) => serial(async () => { await stop(id); }),
  };
  Object.defineProperty(adapter, "secrets", { enumerable: false });
  return {
    adapter,
    owned,
    rememberMachine: (id: string) => { knownIds.add(id); },
    trackCreate(create: TrackedCreate) {
      trackedCreate = create;
      knownIds.add(create.id);
    },
    refusal: () => refused,
    async cleanup({ immediate = false, watchForLateStart = false } = {}) {
      closing = true;
      if (!immediate) await queue;
      const observed = new Set<string>();
      const foreign = new Set<string>();
      const absentIds = new Set<string>();
      const watch = watchForLateStart || uncertain !== undefined;
      const appeared = (id: string) => !knownBeforeCreate.has(id) && !foreign.has(id);
      const hasCandidate = () => [...knownIds, ...observed].some(appeared);
      const controller = new AbortController();
      const { signal } = controller;
      const deadline = Date.now() + CLEANUP_CONFIRM_MS;
      const timer = setTimeout(() => controller.abort(), CLEANUP_CONFIRM_MS);
      let listedOnce = false;
      let listed: Awaited<ReturnType<typeof owned>> | undefined;
      let absent = false;
      let confirmed = false;
      let following = false;
      let ended: TrackedCreate | undefined;
      try {
        while (!signal.aborted && Date.now() < deadline) {
          // Read absence in a fresh turn after a tracked create reaches a terminal state.
          const create = trackedCreate;
          const settled = !create || create === ended;
          if (create && !settled && !following) {
            following = true;
            void create.wait(signal).then(() => { ended = create; }, () => {}).finally(() => { following = false; });
          }
          listed = await owned().catch(() => undefined);
          if (signal.aborted || Date.now() >= deadline) {
            absent = false;
            break;
          }
          for (const { id, expiresAt } of listed ?? []) {
            observed.add(id);
            if (id === trackedCreate?.id && trackedCreate.deleteAt === undefined && Number.isFinite(expiresAt)) {
              trackedCreate.deleteAt = expiresAt;
            }
          }
          const ids = new Set([...knownIds, ...observed]);
          const results = await Promise.allSettled([...ids].map(id => stop(id, foreign, signal, absentIds)));
          absent = !signal.aborted && Date.now() < deadline && listed?.length === 0 &&
            (listedOnce || ids.size > 0) && settled && trackedCreate === create &&
            [...knownIds].every(id => ids.has(id)) && results.every(result => result.status === "fulfilled" && result.value);
          if (absent) {
            if (uncertain !== undefined && [...observed].some(appeared)) {
              activeKey = activeId = uncertain = undefined;
            }
            if (uncertain === undefined && (!watch || hasCandidate())) {
              confirmed = true;
              break;
            }
          }
          listedOnce ||= listed !== undefined;
          const remaining = deadline - Date.now();
          if (!signal.aborted && remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
        }
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
      const failures: RunFnError[] = [];
      const unresolved = uncertain !== undefined || (watch && !hasCandidate());
      if (listed === undefined || (!confirmed && (!absent || !unresolved))) failures.push(new RunFnError("STOP_FAILED"));
      if (unresolved) failures.push(new RunFnError("RESULT_UNKNOWN"));
      if (failures.length) {
        let message = "Instabox live test cleanup could not be confirmed.";
        if (listed === undefined) message += " The machine list could not be read.";
        else if (listed.length > 0) message += " The machine was still listed at the end of cleanup.";
        throw new AggregateError(failures, message);
      }
    },
  };
}
