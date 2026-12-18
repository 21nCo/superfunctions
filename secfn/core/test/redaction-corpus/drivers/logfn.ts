import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { redactEvent, type RedactionOptions } from "../../../../../logfn/typescript/src/pipeline/redact.js";
import { vectorEvent, type RedactionVector } from "../../../../../logfn/typescript/test/vectors.js";
import { flatten, type Driver, type DriverRun } from "../evaluate.js";
import type { RedactionCase } from "../schema.js";

/** `context.options` of a LogFn case: the redaction options and caller layers of the vector shape. */
interface LogFnOptions {
  redaction?: Record<string, unknown>;
  layers?: RedactionVector["layers"];
}

const optionsOf = (testCase: RedactionCase) => (testCase.context?.options ?? {}) as LogFnOptions;

/** Both runtimes see the redacted event as its JSON text, as a sink writes it. */
function run(json: string): DriverRun {
  const value: unknown = JSON.parse(json);
  return { output: flatten(value), value };
}

/** An Array subclass whose own serializer returns `serialized` (`{ $subclass: { items, serialized } }`). */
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
    const options = optionsOf(testCase);
    const vector = { id: testCase.id, description: "", input: structuredClone(input), layers: options.layers, expected: {} } as RedactionVector;
    const event = vectorEvent(vector);
    if (event.ctx) event.ctx = withSubclasses(event.ctx) as Record<string, unknown>;
    return run(JSON.stringify(redactEvent(event, options.redaction as RedactionOptions | undefined)));
  },
};

const PYTHON = process.env.REDACTION_CORPUS_PYTHON || "python3";
const logfnPython = (path: string) => fileURLToPath(new URL(`../../../../../logfn/python/${path}`, import.meta.url));

/** One long-lived Python process answers every case in order, one JSON line per request. */
let child: { process: ChildProcessWithoutNullStreams; replies: AsyncIterator<string> } | undefined;
let queue: Promise<unknown> = Promise.resolve();

function python() {
  if (!child) {
    const process_ = spawn(PYTHON, ["-I", fileURLToPath(new URL("./logfn_python.py", import.meta.url)), logfnPython("src"), logfnPython("tests")], { stdio: "pipe" });
    process_.stderr.setEncoding("utf8");
    let stderr = "";
    process_.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    process_.on("exit", (code) => { if (code) console.error(`logfn Python driver exited with ${code}: ${stderr}`); child = undefined; });
    process_.unref();
    process.once("exit", () => process_.kill());
    child = { process: process_, replies: createInterface({ input: process_.stdout })[Symbol.asyncIterator]() };
  }
  return child;
}

async function ask(request: unknown): Promise<string> {
  const { process: worker, replies } = python();
  worker.stdin.write(`${JSON.stringify(request)}\n`);
  const reply = await replies.next();
  if (reply.done) throw new Error("logfn Python driver closed its output");
  const parsed = JSON.parse(reply.value) as { output?: string; error?: string };
  if (parsed.error !== undefined) throw new Error(`logfn Python driver: ${parsed.error}`);
  return parsed.output!;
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
    const options = optionsOf(testCase);
    // Requests are answered in order, so each waits for the one before it.
    const reply = queue.then(() => ask({ input, options: options.redaction ?? {}, layers: options.layers ?? null }));
    queue = reply.catch(() => undefined);
    return run(await reply);
  },
};
