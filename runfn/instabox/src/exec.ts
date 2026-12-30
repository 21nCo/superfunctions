import { RunFnError, type AdapterExecOptions } from "@runfn/core";
import { WORKSPACE, workspacePath } from "./workspace.js";
import { discard, record, unknownResult, type Api } from "./http.js";

export const MAX_EXEC_MS = 600_000;
// Bound one decoded event while allowing a long command to stream many events.
const MAX_EVENT_CHARS = 8 * 1024 * 1024;
// Core waits five seconds for termination before falling back to machine deletion.
const EXIT_GRACE_MS = 2_000;
const encoder = new TextEncoder();

type Terminal = { exitCode: number; timedOut: boolean };

function output(api: Api, emit: AdapterExecOptions["onStdout"]) {
  const pattern = new RegExp(api.forms.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  let pending = "";
  return (chunk: string, terminal = false) => {
    const text = (pending + chunk).replace(pattern, "[redacted]");
    let hold = 0;
    if (!terminal) {
      for (const key of api.forms) {
        for (let size = Math.min(text.length, key.length - 1); size > hold; size--) {
          if (text.endsWith(key.slice(0, size))) {
            hold = size;
            break;
          }
        }
      }
    }
    const lastReady = text.charCodeAt(text.length - hold - 1);
    if (!terminal && lastReady >= 0xd800 && lastReady <= 0xdbff) hold++;
    const ready = text.slice(0, text.length - hold);
    pending = text.slice(text.length - hold);
    if (ready) emit?.(encoder.encode(ready));
  };
}

export async function execute(api: Api, machine: string, input: AdapterExecOptions): Promise<Terminal> {
  const { timeoutMs, signal, command, cwd, env } = input;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RunFnError("INVALID_INPUT");
  if (timeoutMs > MAX_EXEC_MS) throw new RunFnError("UNSUPPORTED");
  if (signal.aborted) throw new RunFnError("ABORTED");
  const argv = typeof command === "string" ? ["sh", "-c", command] : command;
  if (!Array.isArray(argv) || !argv[0] ||
    argv.some((arg) => typeof arg !== "string" || arg.includes("\0") || api.containsKey(arg)) ||
    Object.entries(env ?? {}).some(([key, value]) => api.containsKey(key) || api.containsKey(value))) {
    throw new RunFnError("INVALID_INPUT");
  }
  const body = JSON.stringify({
    argv,
    ...(cwd !== undefined && { cwd: cwd === "." ? WORKSPACE : workspacePath(api, cwd) }),
    ...(env !== undefined && { envs: env }),
    timeoutSeconds: Math.ceil(timeoutMs / 1_000),
  });
  const transport = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  const afterAbort = () => { grace = setTimeout(() => transport.abort(), EXIT_GRACE_MS); };
  const clearExitGrace = () => {
    clearTimeout(grace);
    signal.removeEventListener("abort", afterAbort);
  };
  signal.addEventListener("abort", afterAbort, { once: true });
  const response = await api.request(machine + "/exec", {
    method: "POST",
    headers: { Accept: "text/event-stream", "Content-Type": "application/json" },
    signal: transport.signal,
    body,
  }, { uncertain: true }).catch(error => {
    clearExitGrace();
    throw error;
  });
  if (!response.body || response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "text/event-stream") {
    clearExitGrace();
    discard(response);
    throw unknownResult();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const stdout = output(api, input.onStdout);
  const stderr = output(api, input.onStderr);
  let started = false;
  let buffer = "";
  let event = "";
  let data: string[] = [];
  let eventChars = 0;
  const endings = /\r\n|\r|\n/g;

  function announceStart() {
    if (!started) {
      started = true;
      input.onStart?.();
    }
  }

  function readLine(line: string): Terminal | undefined {
    if (line) {
      const delimiter = line.indexOf(":");
      const field = delimiter < 0 ? line : line.slice(0, delimiter);
      const value = delimiter < 0 ? "" : line.slice(delimiter + 1).replace(/^ /, "");
      if (field === "event") event = value;
      if (field === "data") data.push(value);
      return;
    }
    const type = event;
    const payload = data.length ? data.join("\n") : undefined;
    event = "";
    data = [];
    eventChars = 0;
    if (payload === undefined) return;
    if (type === "error") throw unknownResult();
    if (type === "stdout" || type === "stderr") {
      if (signal.aborted) return;
      const { data: chunk } = record(JSON.parse(payload));
      if (typeof chunk !== "string") throw unknownResult();
      announceStart();
      if (!signal.aborted) (type === "stdout" ? stdout : stderr)(chunk);
    }
    if (type === "exit") {
      const { exitCode, timedOut } = record(JSON.parse(payload));
      if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode) || typeof timedOut !== "boolean") {
        throw unknownResult();
      }
      // The API uses the same event when it never started the command.
      if (signal.aborted) return { exitCode, timedOut };
      if (timedOut) throw unknownResult();
      announceStart();
      if (!signal.aborted) stdout("", true);
      if (!signal.aborted) stderr("", true);
      return { exitCode, timedOut };
    }
  }

  const cancel = () => { void reader.cancel().catch(() => {}); };
  transport.signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!transport.signal.aborted) {
      const chunk = await reader.read();
      if (transport.signal.aborted) break;
      // Only a trailing CR from the previous chunk can become a delimiter.
      endings.lastIndex = Math.max(0, buffer.length - 1);
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      let start = 0;
      for (const ending of buffer.matchAll(endings)) {
        const end = ending.index! + ending[0].length;
        if (!chunk.done && ending[0] === "\r" && end === buffer.length) break;
        if (ending.index! > start) {
          eventChars += end - start;
          if (eventChars > MAX_EVENT_CHARS) throw unknownResult();
        }
        const terminal = readLine(buffer.slice(start, ending.index));
        if (terminal) return terminal;
        start = end;
      }
      buffer = buffer.slice(start);
      if (eventChars + buffer.length > MAX_EVENT_CHARS) throw unknownResult();
      if (chunk.done) break;
    }
    throw unknownResult();
  } catch {
    throw unknownResult();
  } finally {
    clearExitGrace();
    transport.signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
