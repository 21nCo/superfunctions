// The E2B runner and poll helper import the E2B adapter/SDK, which this script does not load.
import { randomUUID } from "node:crypto";
import { RunFnError, runfn, type AdapterCreateOptions, type Machine } from "@runfn/core";
import { instabox, type InstaboxOptions } from "../src/index.js";
import { connect, getMachine, MACHINE_ID, readJson, record, unknownResult, type Api } from "../src/http.js";
import { guardLiveInstabox, type TrackedCreate } from "../src/__tests__/live-guard.js";

export const MINUTE = 60_000;
export const MAX_STARTS = 4;
export const RUN_LIMIT = 10 * MINUTE;
export const READBACK_MS = 10_000;
export const TEMPLATE = "agent-browser";

export type Entry = { name: string; value: string };
export type Connection = Pick<InstaboxOptions, "apiKey" | "apiOrigin" | "fetch">;

export class LiveFailure extends Error {}

export function diagnostic(error: unknown): string {
  if (error instanceof LiveFailure) return error.message;
  if (error instanceof RunFnError) return error.code;
  return "Unexpected failure.";
}

export function validId(id: unknown): id is string {
  return typeof id === "string" && MACHINE_ID.test(id);
}

async function listRun(api: Api, run: string, signal = AbortSignal.timeout(READBACK_MS)) {
  const query = new URLSearchParams({ metadata: "runfnLive:" + run });
  const seen = new Set<string>();
  const matches = [];
  while (true) {
    const page = record(await readJson(await api.request("/v1/machines?" + query, { signal })));
    if (!Array.isArray(page.machines)) throw new RunFnError("PROVIDER_UNAVAILABLE");
    for (const value of page.machines) {
      const machine = record(value);
      if (machine.state === "deleted" || record(machine.metadata).runfnLive !== run) continue;
      if (!validId(machine.id) || api.containsKey(machine.id)) throw new RunFnError("PROVIDER_UNAVAILABLE");
      matches.push({ id: machine.id, metadata: { runfnLive: run }, expiresAt: Date.parse(String(machine.deleteAt)) });
    }
    const cursor = page.nextCursor;
    if (cursor === null) return matches;
    if (typeof cursor !== "string" || !cursor || seen.has(cursor)) throw new RunFnError("PROVIDER_UNAVAILABLE");
    seen.add(cursor);
    query.set("cursor", cursor);
  }
}

async function createComparison(api: Api, input: AdapterCreateOptions, secretName: string, remember: (create: TrackedCreate) => void,
  callerSignal?: AbortSignal) {
  const limit = AbortSignal.timeout(MINUTE);
  const signal = callerSignal ? AbortSignal.any([callerSignal, limit]) : limit;
  const requestedAt = Date.now();
  const response = await api.request("/v1/machines", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "Idempotency-Key": input.idempotencyKey },
    body: JSON.stringify({
      name: "runfn-control-" + input.idempotencyKey,
      templateId: TEMPLATE,
      metadata: input.metadata,
      deleteAfterSeconds: 60,
      vault: true,
      envSecrets: [secretName],
    }),
  }, { uncertain: true });
  let operation: Record<string, unknown>;
  try {
    operation = record(await readJson(response));
  } catch {
    throw unknownResult();
  }
  const { id: operationId, machineId } = operation;
  if (typeof operationId !== "string" || !/^op_[a-zA-Z0-9_-]+$/.test(operationId) || !validId(machineId) ||
      api.containsKey(machineId) || api.containsKey(operationId)) throw unknownResult();

  async function wait(signal: AbortSignal) {
    while (operation.state === "running" || operation.state === "queued") {
      signal.throwIfAborted();
      const next = record(await readJson(await api.request("/v1/operations/" + operationId + "?wait=2s", { signal })));
      if (next.id !== operationId || next.machineId !== machineId) throw unknownResult();
      signal.throwIfAborted();
      operation = next;
    }
    if (operation.state !== "succeeded" && operation.state !== "failed") throw unknownResult();
    return operation;
  }

  const create: TrackedCreate = { id: machineId, requestedAt, wait };
  remember(create);
  if ((await wait(signal)).state === "failed") throw api.failure(operation.error);
  const machine = await getMachine(api, machineId, signal);
  const expiresAt = Date.parse(String(machine?.deleteAt));
  const createdAt = Date.parse(String(machine?.createdAt));
  if (!machine || machine.state !== "running" || machine.vault !== true ||
      !Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > createdAt + 61_000 ||
      record(machine.metadata).runfnLive !== input.metadata?.runfnLive) throw unknownResult();
  create.deleteAt = expiresAt;
  return { id: machineId, expiresAt, metadata: { runfnLive: String(input.metadata?.runfnLive) } };
}

export function openSession(connection: Connection, run: string, comparison?: Entry) {
  const api = connect(connection);
  const real = instabox(connection);
  const list = (signal?: AbortSignal) => listRun(api, run, signal);
  let tracked: TrackedCreate | undefined;
  const guard: ReturnType<typeof guardLiveInstabox> = guardLiveInstabox({
    ...real,
    get secrets() { return real.secrets; },
    list: () => list(),
    create: comparison === undefined ? real.create : (input, signal) =>
      createComparison(api, input, comparison.name, create => {
        tracked = create;
        guard.trackCreate(create);
      }, signal),
  }, run, connection, TEMPLATE);
  return {
    guard,
    list,
    detail: (id: string, signal: AbortSignal) => getMachine(api, id, signal),
    cleanupFailure() {
      const message = "Machine cleanup could not be confirmed.";
      if (!tracked) return new LiveFailure(message);
      let schedule = "Provider reported no automatic deletion deadline.";
      if (tracked.deleteAt === undefined) {
        schedule = "Requested deletion 60 seconds after creation (request-time estimate " + new Date(tracked.requestedAt + MINUTE).toISOString() + ").";
      } else if (tracked.deleteAt !== null) {
        schedule = "Scheduled automatic deletion: " + new Date(tracked.deleteAt).toISOString() + ".";
      }
      return new LiveFailure(message + " Comparison machine " + tracked.id + ". " + schedule);
    },
  };
}

export type Session = ReturnType<typeof openSession>;

export interface PointSession extends Session {
  readonly run: string;
  readonly signal: AbortSignal;
  start(maxLifeMs: number, leaseMs?: number): ReturnType<Session["guard"]["adapter"]["create"]>;
  startChild<T>(run: (remember: (id: string) => void) => Promise<T>): Promise<T>;
  attach(id: string): Promise<Machine>;
}

export interface Runner {
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  use<T>(run: (ctx: PointSession) => Promise<T>, comparison?: Entry): Promise<T>;
}

export type Point = (runner: Runner) => Promise<void>;

export async function runPoints(points: readonly Point[], { open, signal: callerSignal, log, limitMs = RUN_LIMIT }: {
  open: (run: string, comparison?: Entry) => Session;
  signal: AbortSignal;
  log: (line: string) => void;
  limitMs?: number;
}) {
  const began = performance.now();
  const limit = new AbortController();
  const signal = AbortSignal.any([callerSignal, limit.signal]);
  const timer = setTimeout(() => limit.abort(new LiveFailure("Run time limit reached.")), limitMs);
  let starts = 0;
  let busy = false;
  const sessions: Session[] = [];

  async function use<T>(perform: (ctx: PointSession) => Promise<T>, comparison?: Entry) {
    signal.throwIfAborted();
    if (busy) throw new LiveFailure("A machine already holds the run slot.");
    busy = true;
    const run = randomUUID();
    const session = open(run, comparison);
    sessions.push(session);
    const { guard } = session;
    const client = runfn({ providers: [guard.adapter] });
    let started = false;
    let acknowledged = false;
    let cleaning: Promise<void> | undefined;

    function reserve() {
      signal.throwIfAborted();
      if (started || starts >= MAX_STARTS) throw new LiveFailure("Machine start limit reached.");
      started = true;
      starts++;
    }

    function remember(id: string) {
      guard.rememberMachine(id);
      acknowledged = true;
    }

    function clean() {
      cleaning ??= guard.cleanup({
        immediate: signal.aborted,
        watchForLateStart: started && !acknowledged && !guard.refusal(),
      });
      return cleaning;
    }

    let cancel!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => {
        void clean().catch(() => {});
        reject(signal.reason);
      };
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      signal.throwIfAborted();
      return await Promise.race([interrupted, perform({
        ...session, run, signal,
        async start(maxLifeMs, leaseMs = maxLifeMs) {
          reserve();
          const result = await guard.adapter.create({ idempotencyKey: run, maxLifeMs, leaseMs }, signal);
          remember(result.id);
          return result;
        },
        async startChild(start) {
          reserve();
          return start(remember);
        },
        attach(id) {
          signal.throwIfAborted();
          return client.machines.attach({ provider: "instabox", id });
        },
      })]);
    } finally {
      signal.removeEventListener("abort", cancel);
      await clean().catch(() => { throw session.cleanupFailure(); });
      busy = false;
    }
  }

  try {
    for (const point of points) {
      signal.throwIfAborted();
      await point({ signal, log, use });
    }
    signal.throwIfAborted();
    for (const session of sessions) await session.guard.cleanup().catch(() => { throw session.cleanupFailure(); });
    signal.throwIfAborted();
    log("All run machines confirmed gone.");
  } finally {
    clearTimeout(timer);
    log(`Elapsed ${((performance.now() - began) / MINUTE).toFixed(2)} min. ${starts}/${MAX_STARTS} starts.`);
  }
}
