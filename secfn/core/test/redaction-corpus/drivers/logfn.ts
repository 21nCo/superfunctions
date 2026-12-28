import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { redactEvent, type RedactionOptions } from "../../../../../logfn/typescript/src/pipeline/redact.js";
import { vectorEvent, type RedactionVector } from "../../../../../logfn/typescript/test/vectors.js";
import { flatten, type Driver, type DriverRun } from "../evaluate.js";
import { buildInput, type RedactionCase } from "../schema.js";

/** `context.options` of a LogFn case: the vector's redaction options. */
interface LogFnOptions {
  redaction?: Record<string, unknown>;
}

const optionsOf = (testCase: RedactionCase) => (testCase.context?.options ?? {}) as LogFnOptions;

/** A case input is a vector input; caller layers ride along as `$layers`, so their secrets are spans of the input. */
function split(input: unknown): { input: Record<string, unknown>; layers: RedactionVector["layers"] | null } {
  const { $layers, ...rest } = structuredClone(input) as Record<string, unknown>;
  return { input: rest, layers: ($layers ?? null) as RedactionVector["layers"] | null };
}

/** Both runtimes see the redacted event as its JSON text, as a sink writes it. */
function run(json: string): DriverRun {
  const value: unknown = JSON.parse(json);
  return { output: flatten(value), value, serialized: json };
}

/**
 * `{ $subclass: { items, iterated?, serialized } }`: an Array subclass of what iteration yields (`iterated`, else
 * `items`; a JavaScript array iterates its storage) whose own serializer returns `serialized`.
 */
function withSubclasses(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  const spec = (value as { $subclass?: { items: unknown[]; iterated?: unknown[]; serialized: unknown } }).$subclass;
  if (spec && Object.keys(value).length === 1) {
    class Encoded extends Array { toJSON() { return spec!.serialized; } }
    return Encoded.from(spec.iterated ?? spec.items);
  }
  seen.add(value);
  for (const [key, item] of Object.entries(value)) (value as Record<string, unknown>)[key] = withSubclasses(item, seen);
  return value;
}

/** Builds the TypeScript event for `testCase`, with `$subclass` wrappers attached. */
function buildTypescriptEvent(testCase: RedactionCase, input: unknown) {
  const { input: vectorInput, layers } = split(input);
  const vector = { id: testCase.id, description: "", input: vectorInput, ...(layers ? { layers } : {}), expected: {} } as unknown as RedactionVector;
  const event = vectorEvent(vector);
  if (event.ctx) event.ctx = withSubclasses(event.ctx) as Record<string, unknown>;
  return event;
}

/** Collects iterated elements of every Array subclass in `value`, bypassing `toJSON`. */
function collectIteratedSubclasses(value: unknown, seen = new WeakSet<object>(), found: unknown[][] = []): unknown[][] {
  if (!value || typeof value !== "object" || seen.has(value)) return found;
  seen.add(value);
  if (Array.isArray(value) && Object.getPrototypeOf(value) !== Array.prototype) {
    found.push([...value]);
    return found;
  }
  for (const item of Object.values(value)) collectIteratedSubclasses(item, seen, found);
  return found;
}

/** The event as JSON text, redacted by the dev TypeScript redactor or, for `redact: false`, as built. */
function typescriptEvent(testCase: RedactionCase, input: unknown, redact: boolean): string {
  const event = buildTypescriptEvent(testCase, input);
  return JSON.stringify(redact ? redactEvent(event, optionsOf(testCase).redaction as RedactionOptions | undefined) : event);
}

/** The unreleased dev TypeScript redactor (`redactEvent` with default rules), mirrored by the Python one. */
export const logfnDriver: Driver = {
  product: "logfn",
  mode: "redact",
  entries: ["logfn.redactEvent"],
  implementation: "@logfn/core dev redactor (logfn/typescript/src/pipeline/redact.ts redactEvent; unreleased, 0.1.1 predates it)",
  available: async () => true,
  run: async (testCase, input) => run(typescriptEvent(testCase, input, true)),
};

const PYTHON = process.env.REDACTION_CORPUS_PYTHON || "python3";
/** Longest wait for one Python reply; a hung redactor fails its case instead of the whole run. */
const REPLY_TIMEOUT_MS = 120_000;
const logfnPython = (path: string) => fileURLToPath(new URL(`../../../../../logfn/python/${path}`, import.meta.url));

interface Worker {
  process: ChildProcessWithoutNullStreams;
  replies: AsyncIterator<string>;
  /** Rejects when the process fails or exits, so a pending request never waits forever. */
  failed: Promise<never>;
}

/** One long-lived Python process answers every case in order, one JSON line per request. */
let worker: Worker | undefined;
let queue: Promise<unknown> = Promise.resolve();
let exitHook = false;
/** Workers being stopped; `close` waits for them too. */
const retiring = new Set<Promise<void>>();

/** Stops a worker: SIGTERM, then SIGKILL if it is still running after a grace period. */
function retire(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.stdin.end();
  child.kill();
  const grace = setTimeout(() => child.kill("SIGKILL"), 5_000);
  return exited.finally(() => clearTimeout(grace));
}

function python(): Worker {
  if (worker) return worker;
  const child = spawn(PYTHON, ["-I", fileURLToPath(new URL("./logfn_python.py", import.meta.url)), logfnPython("src"), logfnPython("tests")], { stdio: "pipe" });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
  const failed = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`logfn Python driver failed to run: ${error.message}`)));
    child.once("exit", (code, signal) => reject(new Error(`logfn Python driver exited (${signal ?? code}): ${stderr}`)));
  });
  failed.catch(() => undefined);
  // A closed pipe surfaces through `failed`; without these handlers an EPIPE would be an uncaught error.
  child.stdin.on("error", () => undefined);
  child.once("exit", () => { if (worker?.process === child) worker = undefined; });
  child.unref();
  if (!exitHook) {
    exitHook = true;
    process.once("exit", () => worker?.process.kill("SIGKILL"));
  }
  worker = { process: child, replies: createInterface({ input: child.stdout })[Symbol.asyncIterator](), failed };
  return worker;
}

export interface PythonHooks {
  str: string;
  reduce: string;
  iterated: string;
}

export interface TypescriptHooks {
  toJSON: string;
  iterated: string;
}

interface PythonReply {
  output?: string;
  hooks?: PythonHooks;
  error?: string;
}

async function ask(request: unknown): Promise<PythonReply> {
  const { process: child, replies, failed } = python();
  child.stdin.write(`${JSON.stringify(request)}\n`);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("logfn Python driver did not reply in time")), REPLY_TIMEOUT_MS); });
  try {
    const reply = await Promise.race([replies.next(), failed, timeout]);
    if (reply.done) throw new Error("logfn Python driver closed its output");
    const parsed = JSON.parse(reply.value) as PythonReply;
    if (parsed.error !== undefined) throw new Error(`logfn Python driver: ${parsed.error}`);
    return parsed;
  } catch (error) {
    // After a failed or late reply the stream is out of step: stop this worker, the next request starts a new one.
    if (worker?.process === child) { worker = undefined; retiring.add(retire(child)); }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The JSON request object sent to `drivers/logfn_python.py` for one case. */
export function pythonRequest(testCase: RedactionCase, input: unknown): { input: Record<string, unknown>; options: Record<string, unknown>; layers: RedactionVector["layers"] | null } {
  const { input: vectorInput, layers } = split(input);
  return { input: vectorInput, options: optionsOf(testCase).redaction ?? {}, layers };
}

function pythonReply(testCase: RedactionCase, input: unknown, redact: boolean): Promise<PythonReply> {
  const request = { ...pythonRequest(testCase, input), raw: !redact };
  // Requests are answered in order, so each waits for the one before it.
  const reply = queue.then(() => ask(request));
  queue = reply.catch(() => undefined);
  return reply;
}

function pythonEvent(testCase: RedactionCase, input: unknown, redact: boolean): Promise<string> {
  return pythonReply(testCase, input, redact).then((reply) => reply.output!);
}

/** The event a case builds, as each runtime's sink would write it without redaction: shows a fixture's hooks reach the output. */
export const unredacted = (runtime: "typescript" | "python", testCase: RedactionCase): Promise<string> =>
  runtime === "typescript" ? Promise.resolve(typescriptEvent(testCase, buildInput(testCase), false)) : pythonEvent(testCase, buildInput(testCase), false);

/** Per-hook unredacted payloads for a subclass fixture (`toJSON` + iteration in TypeScript; `str`, `__reduce__` + iteration in Python). */
export async function unredactedHooks(runtime: "typescript", testCase: RedactionCase): Promise<TypescriptHooks>;
export async function unredactedHooks(runtime: "python", testCase: RedactionCase): Promise<PythonHooks>;
export async function unredactedHooks(runtime: "typescript" | "python", testCase: RedactionCase): Promise<TypescriptHooks | PythonHooks> {
  const input = buildInput(testCase);
  if (runtime === "typescript") {
    const event = buildTypescriptEvent(testCase, input);
    return {
      toJSON: JSON.stringify(event),
      iterated: JSON.stringify(collectIteratedSubclasses(event.ctx)),
    };
  }
  const reply = await pythonReply(testCase, input, false);
  return reply.hooks!;
}

/** Probes whether `command` is Python 3.10+, escalating straight to SIGKILL on timeout so a SIGTERM-ignoring process cannot stall collection. */
export function probePython(command = PYTHON, timeoutMs = 15_000): boolean {
  return spawnSync(command, ["-I", "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"], {
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    stdio: "ignore",
  }).status === 0;
}

/** The dev Python redactor (`logfn.redact_event`), run with the same cases; needs Python 3.10 or later. */
export const logfnPythonDriver: Driver = {
  product: "logfn",
  floor: "logfn-python",
  mode: "redact",
  entries: ["logfn.redactEvent"],
  implementation: "logfn (Python) dev redactor (logfn/python/src/logfn/redact.py redact_event; unreleased, PyPI 0.0.1 predates it)",
  available: async () => probePython(),
  run: async (testCase, input) => run(await pythonEvent(testCase, input, true)),
  close: async () => {
    const current = worker;
    worker = undefined;
    if (current) retiring.add(retire(current.process));
    await Promise.all(retiring);
    retiring.clear();
  },
};
