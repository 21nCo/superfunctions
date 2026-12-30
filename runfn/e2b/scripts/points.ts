import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inspect, isDeepStrictEqual } from "node:util";
import { RunFnError } from "@runfn/core";
import { CALLER_LIFE, expectGone, killedCaller, poll } from "./killed-caller.js";
import { LiveFailure, MINUTE, PAUSE_LIFE, type Point } from "./run.js";

const MIB = 1024 * 1024;
const TRANSFER_PATH = "runfn-transfer";
const LEASE = 30_000;

async function folderHashes(root: string) {
  const entries = (await readdir(root, { recursive: true })).sort();
  return Promise.all(entries.map(async path => {
    const file = join(root, path);
    const stat = await lstat(file);
    if (stat.isDirectory()) return { path, directory: true };
    if (!stat.isFile()) throw new LiveFailure("The copied folder contains an unexpected file type.");
    return { path, size: stat.size, sha256: createHash("sha256").update(await readFile(file)).digest("hex") };
  }));
}

export function livePoints(apiKey: string, entry: string, keyFile: string): Point[] {
  return [
    {
      name: "killed-caller",
      maxLifeMs: CALLER_LIFE,
      async execute(context) {
        await killedCaller(context, entry, keyFile);
        return "SIGKILL landed during a command. The machine expired on its 30-second lease.";
      },
    },
    {
      name: "renewals",
      maxLifeMs: 2 * MINUTE,
      async execute(context) {
        const machine = await context.start(LEASE);
        let lease = machine.leaseExpiresAt!;
        let extensions = 0;
        const lastRenewal = machine.expiresAt - 9_000;
        while (Date.now() < lastRenewal) {
          await delay(Math.min(8_000, lastRenewal - Date.now()), undefined, { signal: context.signal });
          const confirmed = await context.adapter.renew!(machine.id, Math.min(Date.now() + LEASE, machine.expiresAt));
          if (confirmed > machine.expiresAt || confirmed < lease) throw new LiveFailure("Invalid renewal read-back.");
          if (confirmed > lease) extensions++;
          lease = confirmed;
        }
        if (extensions < 2 || lease < machine.expiresAt - 10_000) {
          throw new LiveFailure("The lease was not steadily extended to the two-minute hard end.");
        }
        await expectGone(context, machine.id, machine.expiresAt);
        return `${extensions} lease extensions confirmed. The machine expired at its two-minute hard end.`;
      },
    },
    {
      name: "transfer",
      maxLifeMs: 5 * MINUTE,
      async execute(context) {
        const tmp = await mkdtemp(join(tmpdir(), "runfn-live-e2b-"));
        try {
          const source = join(tmp, "source");
          const output = join(tmp, "output");
          await mkdir(join(source, "nested", "empty"), { recursive: true });
          for (let index = 0; index < 5; index++) {
            await writeFile(join(source, "nested", `data-${index}.bin`), randomBytes(10 * MIB));
          }
          const info = await context.start(5 * MINUTE);
          const machine = await context.attach(info.id);
          const options = { maxBytes: 50 * MIB, signal: AbortSignal.any([context.signal, AbortSignal.timeout(75_000)]) };
          await machine.files.copyIn(source, TRANSFER_PATH, options);
          await machine.files.copyOut(TRANSFER_PATH, output, options);
          if (!isDeepStrictEqual(await folderHashes(source), await folderHashes(output))) {
            throw new LiveFailure("The downloaded folder differs from the source.");
          }
          return "50 MiB round trip matched by path, length and SHA-256.";
        } finally {
          await rm(tmp, { recursive: true, force: true });
        }
      },
    },
    {
      name: "key",
      maxLifeMs: MINUTE,
      async execute(context) {
        function scan(value: string) {
          if (value.includes(apiKey)) throw new LiveFailure("The key appeared in captured data.");
        }
        const info = await context.start(MINUTE);
        const machine = await context.attach(info.id);
        const options = { timeoutMs: 8_000, signal: context.signal };
        try {
          const command = await machine.exec(["sh", "-c", "echo output; echo error >&2; exit 23"], options);
          const environment = await machine.exec(["env", "-0"], options);
          for (const result of [command, environment]) {
            scan(result.stdout);
            scan(result.stderr);
            if (result.truncated) throw new LiveFailure("The captured data was truncated.");
          }
          if (command.exitCode !== 23 || command.stdout.trim() !== "output" || command.stderr.trim() !== "error" ||
              environment.exitCode !== 0 || !environment.stdout.includes("=") || !environment.stdout.endsWith("\0")) {
            throw new LiveFailure("The command and guest environment probes did not return the expected data.");
          }
          let failed = false;
          try {
            await (await machine.files.read(`missing-${context.run}`)).cancel();
          } catch (error) {
            scan(inspect(error, { showHidden: true, customInspect: false, getters: false }));
            if (!(error instanceof RunFnError) || error.code !== "TRANSFER_FAILED") throw error;
            failed = true;
          }
          if (!failed) throw new LiveFailure("The missing-file probe unexpectedly succeeded.");
          return "No key found in stdout, stderr, the provider error or the guest environment.";
        } catch (error) {
          scan(inspect(error, { showHidden: true, customInspect: false, getters: false }));
          throw error;
        }
      },
    },
    {
      name: "pause",
      maxLifeMs: PAUSE_LIFE,
      needsPro: true,
      async execute(context) {
        const machine = await context.start(5 * MINUTE);
        context.signal.throwIfAborted();
        let paused, resumed;
        try {
          paused = await context.adapter.pause!(machine.id, machine.expiresAt);
          context.signal.throwIfAborted();
          resumed = await context.adapter.resume!(machine.id, machine.expiresAt);
          context.signal.throwIfAborted();
        } catch (error) {
          if (error instanceof RunFnError && error.code === "AUTH_FAILED") {
            return "Skipped. The account refused pause or resume. This check requires E2B Pro or Enterprise.";
          }
          throw error;
        }
        if (paused.id !== machine.id || resumed.id !== machine.id || paused.state !== "paused" ||
            resumed.state !== "running" || machine.expiresAt !== paused.expiresAt || machine.expiresAt !== resumed.expiresAt) {
          throw new LiveFailure("Pause and resume did not retain the machine ID and hard deadline.");
        }
        // A known running machine need not be visible immediately after create.
        await poll(async () => {
          const listed = await context.ownedMachines();
          if (listed.size > 1) throw new LiveFailure("Pause and resume listed more than one machine.");
          return listed.has(machine.id);
        }, context.signal, "The resumed machine did not appear in the run listing.");
        return "One machine paused and resumed with a five-minute configured lease and a 70-minute hard end.";
      },
    },
  ];
}
