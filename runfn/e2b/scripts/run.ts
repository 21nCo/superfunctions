import { randomUUID } from "node:crypto";
import { RunFnError, runfn, type Machine, type RunFnAdapter } from "@runfn/core";
import { makeAdapter } from "../src/index.js";
import { createSdkSandbox, type E2BSandbox } from "../src/sdk.js";
import { guardLiveE2B, LIFE, LIVE_LABEL } from "../src/__tests__/live-guard.js";

export const MINUTE = 60_000;
export const PAUSE_LIFE = 70 * MINUTE;
export const MAX_STARTS = 8;
export const READBACK_MS = 10_000;
const BASE_DOLLARS_PER_SECOND = 0.00003025;
export type Plan = "hobby" | "pro";

export class LiveFailure extends Error {}

export function diagnostic(error: unknown) {
  if (error instanceof LiveFailure) return error.message;
  if (error instanceof RunFnError) return error.code;
  return "Unexpected failure.";
}

export function connect(apiKey: string, run: string, plan: Plan) {
  let sdk!: E2BSandbox;
  const adapter = makeAdapter({ apiKey, plan }, options => {
    const provider = createSdkSandbox(options);
    sdk = {
      ...provider,
      // The adapter can stop an allocation itself when a verification fails.
      // Apply the same ownership check to those stops at the SDK boundary.
      async kill(id, request) {
        const info = await provider.getInfo(id);
        if (!info) return false;
        if (info.sandboxId !== id || info.metadata[LIVE_LABEL] !== run) throw new RunFnError("STOP_FAILED");
        return provider.kill(id, request);
      },
    };
    return sdk;
  });
  return { adapter, sdk };
}

export interface PointContext {
  readonly run: string;
  readonly signal: AbortSignal;
  readonly sdk: Pick<E2BSandbox, "getInfo">;
  readonly adapter: Pick<RunFnAdapter, "renew" | "pause" | "resume">;
  readonly ownedMachines: () => Promise<Set<string>>;
  start(leaseMs: number): ReturnType<RunFnAdapter["create"]>;
  runChild<T>(task: (remember: (id: string) => void) => Promise<T>): Promise<T>;
  attach(id: string): Promise<Machine>;
}

export interface Point {
  readonly name: string;
  readonly maxLifeMs: number;
  readonly needsPro?: boolean;
  execute(context: PointContext): Promise<string>;
}

export async function runPoints(points: readonly Point[], { plan, signal, log, open }: {
  plan: Plan;
  signal: AbortSignal;
  log: (line: string) => void;
  open: (run: string, plan: Plan) => { adapter: RunFnAdapter; sdk: E2BSandbox };
}) {
  const began = performance.now();
  let starts = 0;
  let reservedMs = 0;
  let confirmed = 0;
  try {
    for (const point of points) {
      signal.throwIfAborted();
      if (point.needsPro && plan === "hobby") {
        log("pause: skipped. This check needs E2B Pro (or Enterprise). The Hobby adapter has a one-hour lifetime.");
        continue;
      }
      const run = randomUUID();
      const { adapter, sdk } = open(run, point.needsPro ? "pro" : "hobby");
      const guard = guardLiveE2B(adapter, sdk, run, point.needsPro ? PAUSE_LIFE : LIFE);
      const pointEnd = new AbortController();
      const pointSignal = AbortSignal.any([signal, pointEnd.signal]);
      const client = runfn({ providers: [{
        ...guard.adapter,
        get secrets() { return guard.adapter.secrets; },
        async renew(id, deadline) {
          // RunFn normally retries soft renewal failures. End a live point
          // immediately on refusal and block any later renewal of its lease.
          pointSignal.throwIfAborted();
          try { return await guard.adapter.renew!(id, deadline); }
          catch (error) {
            pointEnd.abort(error);
            throw error;
          }
        },
      }] });
      let started = false;
      let watchForLateStart = false;
      function reserve() {
        pointSignal.throwIfAborted();
        if (started || starts >= MAX_STARTS) throw new LiveFailure("Machine start limit reached.");
        started = true;
        starts++;
        reservedMs += point.maxLifeMs;
        watchForLateStart = true;
      }
      function remember(id: string) {
        guard.rememberMachine(id);
        watchForLateStart = false;
      }

      log(`${point.name}: run ${run}`);
      let result: string;
      try {
        result = await point.execute({
          run, signal: pointSignal, sdk, adapter: guard.adapter, ownedMachines: guard.ownedMachines,
          async start(leaseMs) {
            reserve();
            try {
              const machine = await guard.adapter.create({ idempotencyKey: run, maxLifeMs: point.maxLifeMs, leaseMs }, pointSignal);
              remember(machine.id);
              return machine;
            } catch (error) {
              if (guard.refusal()) watchForLateStart = false;
              throw error;
            }
          },
          async runChild(task) {
            reserve();
            return task(remember);
          },
          attach: id => client.machines.attach({ id, provider: "e2b" }),
        });
        pointSignal.throwIfAborted();
      } catch (error) {
        const reason = pointSignal.aborted ? pointSignal.reason : error;
        const hint = point.needsPro && reason instanceof RunFnError && reason.code === "AUTH_FAILED"
          ? ". Check the E2B plan and key permissions."
          : "";
        log(`${point.name}: ${diagnostic(reason)}${hint}`);
        throw reason;
      } finally {
        pointEnd.abort();
        try {
          await guard.cleanup({ verifyRun: true, watchForLateStart });
          confirmed++;
          log(`${point.name}: cleanup confirmed (0 machines, 0 snapshots).`);
        } catch {
          const ids = guard.pendingMachines().filter(id => /^[a-z0-9-]+$/i.test(id));
          const openIds = ids.length ? ids.join(", ") : "unknown";
          throw new LiveFailure(`${point.name}: cleanup unconfirmed for run ${run}. Open machine IDs: ${openIds}.`);
        }
      }
      log(`${point.name}: ${result}`);
    }
    signal.throwIfAborted();
    log(`Final read-back across ${confirmed} run labels: 0 machines, 0 snapshots.`);
  } catch (error) {
    if (error instanceof RunFnError) throw new RunFnError(error.code);
    throw new LiveFailure(diagnostic(error));
  } finally {
    const minutes = (performance.now() - began) / MINUTE;
    const budget = reservedMs / 1000 * BASE_DOLLARS_PER_SECOND;
    log(`Elapsed ${minutes.toFixed(2)} min. ${starts}/${MAX_STARTS} starts. Estimated compute ceiling $${budget.toFixed(3)} at E2B base rates.`);
  }
}
