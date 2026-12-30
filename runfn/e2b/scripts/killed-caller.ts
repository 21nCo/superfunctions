import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { RunFnError, runfn } from "@runfn/core";
import { guardLiveE2B, LIVE_LABEL } from "../src/__tests__/live-guard.js";
import { connect, LiveFailure, MINUTE, READBACK_MS, type PointContext } from "./run.js";

export const CALLER_LIFE = MINUTE;
const LEASE = 30_000;
const READY = "runfn-command-running";

export async function poll(read: (signal: AbortSignal) => Promise<boolean>, signal: AbortSignal, failure: string) {
  const timeout = new AbortController();
  const combined = AbortSignal.any([signal, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(new LiveFailure(failure)), READBACK_MS);
  try {
    const cancelled = new Promise<never>((_, reject) => {
      if (combined.aborted) reject(combined.reason);
      else combined.addEventListener("abort", () => reject(combined.reason), { once: true });
    });
    const check = async () => {
      while (!combined.aborted) {
        if (await read(combined)) return;
        await delay(250, undefined, { signal: combined });
      }
      combined.throwIfAborted();
    };
    await Promise.race([cancelled, check()]);
  } finally {
    clearTimeout(timer);
  }
}

export async function expectGone(context: PointContext, id: string, deadline: number) {
  await delay(Math.max(0, deadline - Date.now()), undefined, { signal: context.signal });
  await poll(async signal => {
    const [listed, detail] = await Promise.all([
      context.ownedMachines(),
      context.sdk.getInfo(id, { signal }),
    ]);
    return !listed.has(id) && detail === null;
  }, context.signal, "Machine was still present after the deadline and 10 seconds of read-back.");
}

export async function callerChild(apiKey: string, run: string) {
  const { adapter, sdk } = connect(apiKey, run, "hobby");
  const guard = guardLiveE2B(adapter, sdk, run);
  const commandSignal = new AbortController();
  const client = runfn({ providers: [{
    ...guard.adapter,
    get secrets() { return guard.adapter.secrets; },
    async renew(id, deadline) {
      commandSignal.signal.throwIfAborted();
      try { return await adapter.renew!(id, deadline); }
      catch (error) {
        commandSignal.abort();
        throw error;
      }
    },
  }] });
  const info = await guard.adapter.create({ idempotencyKey: run, maxLifeMs: CALLER_LIFE, leaseMs: LEASE });
  process.send!({ machine: info.id });
  const machine = await client.machines.attach({ provider: "e2b", id: info.id });
  let stdout = "";
  await machine.exec(["sh", "-c", `printf '%s\\n' '${READY}'; exec sleep 120`], {
    timeoutMs: CALLER_LIFE,
    signal: commandSignal.signal,
    onStdout(chunk) {
      stdout += chunk;
      if (stdout === `${READY}\n`) process.send!({ running: true });
    },
  });
}

export async function killedCaller(context: PointContext, entry: string, keyFile: string) {
  return context.runChild(async remember => {
    const child = fork(entry, ["--caller-child", context.run], {
      // The child reads the same file. Its stdout and stderr are never forwarded.
      env: { RUNFN_E2B_KEY_FILE: keyFile },
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let id: string | undefined;
    let killedAt: number | undefined;
    const watchdog = AbortSignal.any([context.signal, AbortSignal.timeout(45_000)]);
    const kill = () => child.kill("SIGKILL");
    watchdog.addEventListener("abort", kill);
    if (watchdog.aborted) kill();
    child.on("message", (message: { machine?: string; running?: boolean }) => {
      if (message.machine && /^[a-z0-9-]+$/i.test(message.machine)) {
        id = message.machine;
        remember(id);
      }
      if (message.running && id && !watchdog.aborted && kill()) killedAt = Date.now();
    });
    const signal = await new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.once("exit", (_code, signal) => resolve(signal));
      child.once("error", reject);
    }).finally(() => watchdog.removeEventListener("abort", kill));

    context.signal.throwIfAborted();
    if (signal !== "SIGKILL" || killedAt === undefined || !id) {
      throw new LiveFailure("Caller failed to report a running command before SIGKILL.");
    }
    const machineId = id;
    await poll(async () => (await context.ownedMachines()).has(machineId),
      context.signal, "The killed caller's machine did not appear in the run listing.");
    const detail = await context.sdk.getInfo(machineId, { signal: context.signal });
    if (!detail || detail.sandboxId !== machineId || detail.metadata[LIVE_LABEL] !== context.run ||
        detail.state !== "running" || !detail.killOnTimeout || !Number.isSafeInteger(detail.endAt) ||
        detail.endAt <= killedAt || detail.endAt > killedAt + LEASE) throw new RunFnError("RESULT_UNKNOWN");
    await expectGone(context, machineId, detail.endAt);
  });
}
