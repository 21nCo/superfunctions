import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

import { processBirthSignature } from "@devfn/processes";
import { runProxySupervisor, type SupervisorController } from "../src/index.js";
import type { SupervisorOptions } from "../src/supervision.js";

export const route = { id: "web", instanceId: "fixture", hostname: "web.localhost", targetHost: "127.0.0.1", targetPort: 1, tls: "off", updatedAt: "test" };
export async function writeRoutes(stateDir: string, routes: unknown[]): Promise<void> {
  await writeFile(path.join(stateDir, "proxy-routes.json"), JSON.stringify({ version: 1, routes }));
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

export function supervisionFixture() {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Could not clean up the supervisor fixture");
  });

  async function stateDirectory(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "devfn-supervision-"));
    cleanups.push(async () => { await rm(dir, { recursive: true, force: true }); });
    return dir;
  }

  function spawnFixture(script = "setInterval(() => {}, 1000)"): ChildProcess {
    const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    cleanups.push(() => stopChild(child));
    return child;
  }

  function startSupervisor(stateDir: string, options: Omit<SupervisorOptions, "signal">) {
    const abort = new AbortController();
    const running = runProxySupervisor(stateDir, { ...options, signal: abort.signal });
    void running.catch(() => undefined); // Teardown awaits and reports a rejection.
    cleanups.push(async () => { abort.abort(); await running; });
    return { abort, running };
  }

  /** A stand-in for Caddy, recorded as the owner and started by the supervisor. */
  function fakeController(stateDir: string, script = "setInterval(() => {}, 1000)") {
    return (onStarted: (child: ChildProcess) => void): SupervisorController & { children: ChildProcess[] } => {
      const children: ChildProcess[] = [];
      // Register before startSupervisor adds its cleanup, so abort and await come first.
      cleanups.push(async () => { await Promise.all(children.map(stopChild)); });
      return {
        children,
        async restartIfStopped(options) {
          if (options?.proceed && !await options.proceed()) return { outcome: "cancelled" };
          const child = spawn(process.execPath, ["-e", script], { stdio: "ignore" });
          children.push(child);
          onStarted(child);
          const birthSignature = await processBirthSignature(child.pid!);
          await writeFile(path.join(stateDir, "proxy-owner.json"), JSON.stringify({ pid: child.pid, ...(birthSignature ? { birthSignature } : {}), startedAt: new Date().toISOString() }));
          return { outcome: "started", pid: child.pid! };
        },
        async whileRoutingLocked<T>(action: () => Promise<T>) { return await action(); },
      };
    };
  }

  return { cleanups, stateDirectory, spawnFixture, startSupervisor, fakeController };
}
