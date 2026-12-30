import { addAbortListener } from "node:events";
import { CommandExitError } from "e2b";
import { quoteArgs, RunFnError, type AdapterExecOptions } from "@runfn/core";
import { mapError, type GuestProcess, type SandboxHandle } from "./sdk.js";

function streamOutput(apiKey: string, emit?: (data: Uint8Array) => void) {
  let pending = "";
  let unsafe = false;
  const encoder = new TextEncoder();
  return {
    push(chunk: string) {
      if (unsafe) return;
      const combined = pending + chunk;
      if (combined.includes(apiKey)) {
        unsafe = true;
        throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
      }
      let tail = Math.min(apiKey.length - 1, combined.length);
      while (tail && !combined.endsWith(apiKey.slice(0, tail))) tail--;
      pending = combined.slice(combined.length - tail);
      if (combined.length > tail) emit?.(encoder.encode(combined.slice(0, combined.length - tail)));
    },
    finish() {
      if (unsafe) throw new RunFnError("PROVIDER_UNAVAILABLE", { mayHaveRun: true });
      if (pending) emit?.(encoder.encode(pending));
    },
  };
}

// Core cancels at the requested timeout and expects a confirmed kill. Keep the
// stream open slightly longer so its own limit does not hide that answer.
const STREAM_GRACE = 5_000;

export async function runCommand(sandbox: SandboxHandle, apiKey: string, options: AdapterExecOptions) {
  const { command, env, cwd, signal, onStart } = options;
  const args = typeof command === "string" ? [command] : command;
  if ([...args, cwd ?? "", ...Object.entries(env ?? {}).flat()].some(value => value.includes(apiKey))) {
    throw new RunFnError("INVALID_INPUT");
  }
  const line = typeof command === "string" ? command : `exec -- ${quoteArgs(command)}`;
  if (line.includes(apiKey)) throw new RunFnError("INVALID_INPUT");
  if (signal.aborted) throw new RunFnError("ABORTED");

  const stdout = streamOutput(apiKey, options.onStdout);
  const stderr = streamOutput(apiKey, options.onStderr);
  let process: GuestProcess | undefined;
  let kill: Promise<boolean> | undefined;
  let killed!: (result: { exitCode: number }) => void;
  const cancellation = new Promise<{ exitCode: number }>(resolve => { killed = resolve; });
  const stop = () => {
    const pid = process?.pid;
    if (pid === undefined) return;
    kill ??= sandbox.commands.kill(pid, { requestTimeoutMs: 750 }).then(confirmed => {
      if (confirmed && signal.aborted) killed({ exitCode: 137 });
      return confirmed;
    }, () => false);
  };
  const subscription = addAbortListener(signal, stop);
  try {
    process = await sandbox.commands.run(line, {
      background: true, retainOutput: false, cwd, envs: env, signal,
      timeoutMs: options.timeoutMs + STREAM_GRACE, onStdout: stdout.push, onStderr: stderr.push,
    });
    if (signal.aborted) stop();
    onStart?.();
    let exitCode: number;
    try {
      exitCode = (await Promise.race([process.wait(), cancellation])).exitCode;
    } catch (error) {
      if (!(error instanceof CommandExitError)) throw error;
      exitCode = error.exitCode;
    }
    stdout.finish();
    stderr.finish();
    return { exitCode };
  } catch (error) {
    if (signal.aborted) {
      stop();
      if (await kill) return { exitCode: 137 };
      throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
    }
    const mapped = mapError(error);
    if (mapped.code === "MACHINE_LOST") throw new RunFnError("MACHINE_LOST", { mayHaveRun: true });
    // Commands.connect exposes no replay cursor or sequence numbers. A second
    // stream cannot establish whether output was skipped after the first broke.
    if (process || mapped.code === "PROVIDER_UNAVAILABLE") {
      stop();
      throw new RunFnError("RESULT_UNKNOWN", { mayHaveRun: true });
    }
    throw mapped;
  } finally {
    subscription[Symbol.dispose]();
    await process?.disconnect().catch(() => {});
  }
}
