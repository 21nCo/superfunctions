import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { runfn } from "@runfn/core";
import { record } from "../src/http.js";
import { CLEANUP_CONFIRM_MS } from "../src/__tests__/live-guard.js";
import { LiveFailure, MINUTE, READBACK_MS, openSession, validId, type Connection, type Entry, type Point,
  type PointSession } from "./run.js";

const CALLER_LIFE = 3 * MINUTE;
const BEFORE_LEASE_END = 3_000;
const RUN_GUEST = 'printf "%s\\n" "$$"; exec -a "$1" sleep 120';
const INSPECT_GUEST = `
  export LC_ALL=C
  if ! args=$(ps -p "$1" -o args= 2>/dev/null); then
    error=$(kill -0 -- "$1" 2>&1)
    [[ "$error" == *"No such process" ]] && exit 3
    exit 4
  fi
  read -r mark _ <<< "$args"
  [[ "$mark" = "$2" ]] || exit 3
  if [[ "$3" = stop ]]; then kill -TERM -- "$1"; fi
`;

function pidFrom(text: string): string {
  const pid = text.trim();
  if (!/^[1-9][0-9]{0,8}$/.test(pid)) throw new LiveFailure("The command did not report a process ID.");
  return pid;
}

async function poll(check: (signal: AbortSignal) => Promise<boolean>, signal: AbortSignal,
  message: string | (() => string), ms = READBACK_MS) {
  const budget = new AbortController();
  const together = AbortSignal.any([signal, budget.signal]);
  const timer = setTimeout(() => budget.abort(new LiveFailure(typeof message === "string" ? message : message())), ms);
  try {
    await Promise.race([
      new Promise<never>((_, reject) => {
        if (together.aborted) reject(together.reason);
        else together.addEventListener("abort", () => reject(together.reason), { once: true });
      }),
      (async () => {
        while (!together.aborted) {
          if (await check(together)) return;
          await delay(250, undefined, { signal: together });
        }
      })(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type ProcessExec = (argv: string[], options: { timeoutMs: number; signal: AbortSignal }) =>
  Promise<{ exitCode: number | null; reason?: string }>;

async function processPresent(exec: ProcessExec, pid: string, mark: string, signal: AbortSignal, action = "inspect") {
  signal.throwIfAborted();
  const result = await exec(["bash", "-c", INSPECT_GUEST, "runfn", pid, mark, action], {
    timeoutMs: 5_000, signal,
  });
  if ((result.reason !== undefined && result.reason !== "exited") || (result.exitCode !== 0 && result.exitCode !== 3)) {
    throw new LiveFailure("The process query failed.");
  }
  return result.exitCode === 0;
}

type Allocation = { id: string; leaseEnd: number; hardEnd: number };
type ChildMessage = { allocation: Allocation } | { pid: string };

export async function callerChild(connection: Connection, run: string, {
  open = openSession,
  send = (message: ChildMessage) => { process.send!(message); },
} = {}) {
  const { guard } = open(connection, run);
  const client = runfn({ providers: [guard.adapter] });
  const machine = await client.machines.create({ provider: "instabox", operationId: run, maxLifeMs: CALLER_LIFE, leaseMs: MINUTE });
  const leaseEnd = machine.leaseExpiresAt!;
  send({ allocation: { id: machine.id, leaseEnd, hardEnd: machine.expiresAt } });
  const remaining = leaseEnd - Date.now();
  if (remaining < 15_000) throw new LiveFailure("The caller lease is too short for the process check.");
  let first = "";
  await machine.exec(["bash", "-c", RUN_GUEST, "runfn", "runfn-" + run], {
    timeoutMs: remaining + 2_000,
    onStdout(chunk) {
      if (first.includes("\n")) return;
      first += chunk;
      if (first.includes("\n")) send({ pid: pidFrom(first) });
    },
  });
}

export async function confirmLeaseGone(ctx: Pick<PointSession, "detail" | "list" | "run" | "signal">, allocation: Allocation) {
  const { id, leaseEnd, hardEnd } = allocation;
  await delay(Math.max(0, leaseEnd - BEFORE_LEASE_END - Date.now()), undefined, { signal: ctx.signal });
  const before = await ctx.detail(id, ctx.signal);
  if (before?.state === "running" && Date.now() >= hardEnd) {
    throw new LiveFailure("The machine was still running after its hard end.");
  }
  if (before?.state !== "running" || record(before.metadata).runfnLive !== ctx.run ||
      Date.parse(String(before.deleteAt)) !== leaseEnd || Date.now() >= leaseEnd) {
    throw new LiveFailure("The machine and its deadline were not confirmed shortly before lease expiry.");
  }
  await delay(Math.max(0, leaseEnd - Date.now()), undefined, { signal: ctx.signal });
  let listed: boolean | undefined;
  await poll(async signal => {
    const detail = await ctx.detail(id, signal);
    if (detail?.state === "running" && Date.now() >= hardEnd) {
      throw new LiveFailure("The machine was still running after its hard end.");
    }
    const machines = await ctx.list(signal).catch(() => undefined);
    listed = machines?.some(machine => machine.id === id);
    return listed === false && (!detail || detail.state === "deleted");
  }, ctx.signal, () => {
    const message = "Machine deletion was not confirmed within 45 seconds after lease expiry.";
    if (listed === undefined) return message + " The machine list could not be read.";
    if (listed) return message + " The machine was still listed at the end of the check.";
    return message;
  }, CLEANUP_CONFIRM_MS);
}

export function killedCaller(entry: string, keyFile: string, launch = fork): Point {
  return ({ use, log }) => use(ctx => ctx.startChild(async remember => {
    const child = launch(entry, ["--caller-child", ctx.run], {
      env: { RUNFN_INSTABOX_KEY_FILE: keyFile },
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let allocation: Allocation | undefined;
    let pid: string | undefined;
    let killed = false;
    const kill = () => { if (!killed) killed = child.kill("SIGKILL"); };
    const exit = new Promise<NodeJS.Signals | null>((resolve, reject) => {
      child.once("exit", (_code, signal) => resolve(signal));
      child.once("error", reject);
    });
    void exit.catch(() => {});
    child.on("message", (message: Partial<{ allocation: Allocation; pid: string }>) => {
      if (message?.allocation && validId(message.allocation.id) &&
          Number.isSafeInteger(message.allocation.leaseEnd) && Number.isSafeInteger(message.allocation.hardEnd) &&
          message.allocation.leaseEnd <= message.allocation.hardEnd) {
        allocation = message.allocation;
        remember(allocation.id);
      }
      if (typeof message?.pid === "string" && /^[1-9][0-9]{0,8}$/.test(message.pid)) pid = message.pid;
    });
    const readiness = new AbortController();
    ctx.signal.addEventListener("abort", kill, { once: true });
    try {
      await Promise.race([
        poll(async () => !!allocation && !!pid, AbortSignal.any([ctx.signal, readiness.signal]),
          "The caller did not report a running command.", MINUTE + 10_000),
        exit.then(() => { throw new LiveFailure("The caller exited before the process check."); }),
      ]);
      if (!allocation || !pid) throw new LiveFailure("The caller did not report a running command.");
      const id = allocation.id;
      const exec: ProcessExec = (command, options) => ctx.guard.adapter.exec!(id, { command, ...options });
      const mark = "runfn-" + ctx.run;
      await poll(signal => processPresent(exec, pid!, mark, signal), ctx.signal, "The command was not running before SIGKILL.");
      kill();
      if (!killed || await exit !== "SIGKILL") throw new LiveFailure("The caller did not exit by SIGKILL.");
      ctx.signal.throwIfAborted();
      const survived = await processPresent(exec, pid, mark, ctx.signal);
      log(`Killed caller: ${survived ? "command survived SIGKILL" : "command ended with its caller"}.`);
      await confirmLeaseGone(ctx, allocation);
      log("Killed caller: machine deletion confirmed after lease expiry.");
    } finally {
      readiness.abort();
      ctx.signal.removeEventListener("abort", kill);
      kill();
    }
  }));
}

export const stoppedCommand: Point = ({ use, log }) => use(async ctx => {
  const info = await ctx.start(MINUTE);
  const machine = await ctx.attach(info.id);
  const mark = "runfn-" + ctx.run;
  let first = "";
  const command = machine.exec(["bash", "-c", RUN_GUEST, "runfn", mark], {
    timeoutMs: 30_000, signal: ctx.signal,
    onStdout(chunk) { if (!first.includes("\n")) first += chunk; },
  });
  void command.catch(() => {});
  await poll(async signal => first.includes("\n") && processPresent(machine.exec, pidFrom(first), mark, signal),
    ctx.signal, "The marked command was not found.");
  const pid = pidFrom(first);
  if (!await processPresent(machine.exec, pid, mark, ctx.signal, "stop")) throw new LiveFailure("The marked command was not stopped.");
  await poll(async signal => !await processPresent(machine.exec, pid, mark, signal),
    ctx.signal, "The marked command remained in the process list.");
  if ((await command).reason !== "exited") throw new LiveFailure("The command did not report a confirmed exit.");
  log("Stopped command: present before the stop and gone afterwards.");
});

export function validateEntry(entry: Entry) {
  if (!/^RUNFN_[A-Z][A-Z0-9_]{0,47}$/.test(entry.name) || !/^test-[a-z0-9][a-z0-9_-]{0,47}$/.test(entry.value)) {
    throw new LiveFailure("Use a synthetic RUNFN_ entry name and a test- value.");
  }
  return entry;
}

// Vault files are home-relative. Direct Org Secrets use an env file and
// symlinks under HOME for file delivery. Org Secrets documents that a shell profile
// loads the env file. Read only the named assignment, without evaluating the file.
const PROBE = `
  name=$1 wanted=$2 seen=0 matched=0
  if [[ -v "$name" ]]; then
    seen=1
    if [[ "$3" == vault && \${!name} == "$wanted" ]]; then matched=1; fi
  fi
  path="$HOME/$name"
  if [[ -f "$path" ]]; then
    [[ -r "$path" ]] || exit 4
    seen=1
    if [[ "$3" == vault ]]; then
      value=$(head -c 128 -- "$path" 2>/dev/null) || exit 4
      if [[ "$value" == "$wanted" ]]; then matched=1; fi
    fi
  fi
  if [[ "$3" == secret ]]; then
    path=/run/instabox/secrets/env
    folder=\${path%/*}
    for dir in "\${folder%/*}" "$folder"; do
      if [[ -e "$dir" || -L "$dir" ]]; then
        [[ -d "$dir" && -r "$dir" && -x "$dir" ]] || exit 4
      fi
    done
    if [[ -e "$path" || -L "$path" ]]; then
      [[ -f "$path" && -r "$path" ]] || exit 4
      lines=$(grep -E "^[[:blank:]]*(export[[:blank:]]+)?$name=" -- "$path" 2>/dev/null)
      case $? in
        0)
          seen=1
          while IFS= read -r line; do
            value=\${line#*=}
            if [[ "$value" == "$wanted" || "$value" == "'$wanted'" || "$value" == "\\"$wanted\\"" ]]; then matched=1; fi
          done <<< "$lines"
          ;;
        1) ;;
        *) exit 4 ;;
      esac
    fi
  fi
  printf '%s%s\\n' "$seen" "$matched"
`;

async function probe(ctx: PointSession, id: string, entry: Entry, kind: "vault" | "secret") {
  ctx.signal.throwIfAborted();
  let status = "";
  const result = await ctx.guard.adapter.exec!(id, {
    command: ["bash", "-lc", PROBE, "runfn", entry.name, entry.value, kind],
    timeoutMs: 5_000, signal: ctx.signal,
    onStdout: bytes => { if (status.length < 4) status += Buffer.from(bytes.subarray(0, 4)).toString(); },
  });
  if (result.exitCode !== 0 || !/^(00|10|11)\n$/.test(status)) throw new LiveFailure("The entry probe failed.");
  return { found: status[0] === "1", matched: status[1] === "1" };
}

export function credentials(vault: Entry, secret: Entry): Point {
  validateEntry(vault);
  validateEntry(secret);
  if (vault.name === secret.name) throw new LiveFailure("Use distinct synthetic entry names.");
  return async ({ use, log }) => {
    const probeBoth = async (ctx: PointSession, description: string) => {
      const { id } = await ctx.start(MINUTE);
      const vaultResult = await probe(ctx, id, vault, "vault");
      const secretResult = await probe(ctx, id, secret, "secret");
      log(`${description} Vault: ${vaultResult.found ? "found" : "not found"}`);
      log(`${description} Secret: ${secretResult.found ? "found" : "not found"}`);
      return { vault: vaultResult, secret: secretResult };
    };
    const runfnMachine = await use(ctx => probeBoth(ctx, "RunFn"));
    const comparison = await use(ctx => probeBoth(ctx, "Comparison"), secret);
    for (const kind of ["vault", "secret"] as const) {
      const verdict = runfnMachine[kind].found ? "failed" : comparison[kind].matched ? "passed" : "not proven";
      log(`${kind === "vault" ? "Vault" : "Secret"}: ${verdict}`);
    }
    if (runfnMachine.vault.found || runfnMachine.secret.found) throw new LiveFailure("The RunFn machine received a synthetic entry.");
    if (!comparison.vault.matched || !comparison.secret.matched) {
      throw new LiveFailure("Credential isolation was not proven for every entry.");
    }
  };
}
