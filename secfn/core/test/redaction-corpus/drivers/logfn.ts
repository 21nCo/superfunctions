import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { redactEvent, type RedactionOptions } from "../../../../../logfn/typescript/src/pipeline/redact.js";
import { vectorEvent, type RedactionVector } from "../../../../../logfn/typescript/test/vectors.js";
import { flatten, type Driver, type DriverRun } from "../evaluate.js";
import type { RedactionCase } from "../schema.js";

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
  return { output: flatten(value), value };
}

/** An Array subclass holding `items` whose own serializer returns `serialized` (`{ $subclass: { items, serialized } }`). */
function withSubclasses(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object" || seen.has(value)) return value;
  const spec = (value as { $subclass?: { items: unknown[]; serialized: unknown } }).$subclass;
  if (spec && Object.keys(value).length === 1) {
    class Encoded extends Array { toJSON() { return spec!.serialized; } }
    return Encoded.from(spec.items);
  }
  seen.add(value);
  for (const [key, item] of Object.entries(value)) (value as Record<string, unknown>)[key] = withSubclasses(item, seen);
  return value;
}

/** The unreleased dev TypeScript redactor (`redactEvent` with default rules), mirrored by the Python one. */
export const logfnDriver: Driver = {
  product: "logfn",
  mode: "redact",
  entries: ["logfn.redactEvent"],
  implementation: "@logfn/core dev redactor (logfn/typescript/src/pipeline/redact.ts redactEvent; unreleased, 0.1.1 predates it)",
  available: async () => true,
  run: async (testCase, input) => {
    const { input: vectorInput, layers } = split(input);
    const vector = { id: testCase.id, description: "", input: vectorInput, ...(layers ? { layers } : {}), expected: {} } as unknown as RedactionVector;
    const event = vectorEvent(vector);
    if (event.ctx) event.ctx = withSubclasses(event.ctx) as Record<string, unknown>;
    return run(JSON.stringify(redactEvent(event, optionsOf(testCase).redaction as RedactionOptions | undefined)));
  },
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
    process.once("exit", () => worker?.process.kill());
  }
  worker = { process: child, replies: createInterface({ input: child.stdout })[Symbol.asyncIterator](), failed };
  return worker;
}

async function ask(request: unknown): Promise<string> {
  const { process: child, replies, failed } = python();
  child.stdin.write(`${JSON.stringify(request)}\n`);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("logfn Python driver did not reply in time")), REPLY_TIMEOUT_MS); });
  try {
    const reply = await Promise.race([replies.next(), failed, timeout]);
    if (reply.done) throw new Error("logfn Python driver closed its output");
    const parsed = JSON.parse(reply.value) as { output?: string; error?: string };
    if (parsed.error !== undefined) throw new Error(`logfn Python driver: ${parsed.error}`);
    return parsed.output!;
  } catch (error) {
    // After a failed or late reply the stream is out of step: stop this worker, the next request starts a new one.
    if (worker?.process === child) { worker = undefined; child.kill(); }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The dev Python redactor (`logfn.redact_event`), run with the same cases; needs Python 3.10 or later. */
export const logfnPythonDriver: Driver = {
  product: "logfn",
  floor: "logfn-python",
  mode: "redact",
  entries: ["logfn.redactEvent"],
  implementation: "logfn (Python) dev redactor (logfn/python/src/logfn/redact.py redact_event; unreleased, PyPI 0.0.1 predates it)",
  available: async () => spawnSync(PYTHON, ["-I", "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)"]).status === 0,
  run: async (testCase, input) => {
    const { input: vectorInput, layers } = split(input);
    // Requests are answered in order, so each waits for the one before it.
    const reply = queue.then(() => ask({ input: vectorInput, options: optionsOf(testCase).redaction ?? {}, layers }));
    queue = reply.catch(() => undefined);
    return run(await reply);
  },
  close: async () => {
    const current = worker;
    worker = undefined;
    if (!current) return;
    const exited = new Promise<void>((resolve) => current.process.once("exit", () => resolve()));
    current.process.stdin.end();
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(() => { current.process.kill(); resolve(); }, 5_000))]);
  },
};
