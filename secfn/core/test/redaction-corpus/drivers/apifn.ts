import { runCollection } from "../../../../../apifn/collections/src/runner/runner.js";
import type { Collection, HttpClientResponse } from "../../../../../apifn/collections/src/types.js";
import { formDecode, percentDecode } from "../../../../../apifn/core/src/redact-keys.js";
import {
  REDACTED, contextOf, createCredentialRegistry, redactBodyIn, redactHeaderMap, redactText, redactTextIn, urlIn, type Context,
} from "../../../../../apifn/core/src/redact.js";
import { flatten, resolveSpan, type Driver, type DriverRun } from "../evaluate.js";

/** `context.options` of an ApiFn case. */
interface ApiFnOptions {
  /** The run's extra credential header names. */
  redactHeaders?: string[];
  /** The base a relative URL or URL header resolves against. */
  base?: string;
  /** The body's Content-Type. */
  contentType?: string;
  /** Report whether a second pass over the output changes nothing (`details.stable`). */
  stable?: boolean;
  /** Report whether the output equals the input exactly (`details.unchanged`). */
  unchanged?: boolean;
}

/** A collector input: the headers and optional body of an exchange. */
type Exchange = { headers?: Record<string, string>; body?: string };

/** A runner input: the request the collection sends and the response the server returns. */
interface RunnerInput {
  request: { method: string; url: string; headers: Record<string, string>; body?: string };
  response: { status: number; headers: Record<string, string>; body: string };
}

/**
 * The response collector registers what the emitter masks under the weak-name gate; a later echo of the case's own
 * spans is then scrubbed by its registry, as the capture test's weak-name check does. The output is that scrubbed echo.
 */
function collect(exchange: Exchange, echo: string, options: ApiFnOptions): string {
  const registry = createCredentialRegistry(options.redactHeaders);
  registry.collectResponse(exchange);
  return registry.scrub(echo);
}

/** The text an input can hold a found value as: as written, without tabs and newlines, and decoded up to three times. */
function readings(input: string): string[] {
  const out = new Set([input, input.replace(/[\t\n\r]/g, "")]);
  for (let round = 0; round < 3; round += 1) {
    for (const text of [...out]) {
      out.add(percentDecode(text));
      out.add(formDecode(text));
      out.add(text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_m, escape: string) => (escape.length === 5 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escape)));
    }
  }
  return [...out];
}

const markers = (text: string): number => text.split(REDACTED).length - 1;

/**
 * Marker provenance, as the capture test checks it: run with a recording capture, every marker the emitter writes
 * over input was reported by a `found()` call, and every reported value is text the input holds (as written or
 * decoded). Input the emitter reports as unreadable is withheld, so its provenance is not checked.
 */
function provenance(input: string, emit: (ctx: Context) => string, redactHeaders: readonly string[]): boolean {
  const found: unknown[][] = [];
  let unparsed = false;
  const ctx: Context = { ...contextOf({ redactHeaders }), capture: { found: (_key, values) => void found.push([...values]), unparsed: () => void (unparsed = true) } };
  const output = emit(ctx);
  if (unparsed) return true;
  if (markers(output) - markers(input) > found.length) return false;
  const sources = readings(input);
  // The base rule's final pass re-reads the emitter's own output: text with a marker in it is never registered.
  return found.every((values) => values.length === 0
    || values.some((item) => typeof item !== "string" || item === "" || item.includes("[REDACTED") || sources.some((text) => text.includes(item))));
}

async function runReport(input: RunnerInput, options: ApiFnOptions): Promise<DriverRun> {
  const { request, response } = input;
  const collection: Collection = {
    info: { name: "Redaction corpus", type: "collection" },
    rootDir: "/tmp",
    environments: { corpus: { name: "corpus", variables: {} } },
    items: [{
      kind: "request", name: "Case", path: "case.yml", seq: 1,
      request: {
        info: { name: "Case", type: "http", seq: 1 },
        http: {
          method: request.method, url: request.url,
          headers: Object.entries(request.headers).map(([name, value]) => ({ name, value })),
          ...(request.body === undefined ? {} : { body: { type: "json", data: request.body } }),
        },
      },
    }],
  } as Collection;
  const reply: HttpClientResponse = { ...response, size: Buffer.byteLength(response.body, "utf8"), duration: 1 };
  const report = await runCollection(collection, {
    environment: "corpus",
    httpClient: { send: async () => reply },
    ...(options.redactHeaders ? { redactHeaders: options.redactHeaders } : {}),
  });
  const results = report.results.map(({ request: sent, response: received }) => ({ request: sent, response: received }));
  const sent = results[0]?.request;
  // The facts the runner tests assert at their report paths besides absent values: the header value and a marker in the body.
  return { output: flatten(results), value: results, details: { authorization: sent?.headers.Authorization, requestBodyMarked: sent?.body?.includes("[REDACTED]") ?? false } };
}

/** One input, or a batch of inputs each redacted on its own. */
const each = <T>(input: unknown): T[] => (Array.isArray(input) ? input as T[] : [input as T]);

/** The emitter of a direct entry over one input, in the context it is given (the public function's own, or a recording one). */
function emitter(entry: string, options: ApiFnOptions): (one: unknown, ctx: Context) => unknown {
  switch (entry) {
    case "apifn.redactText": return (text, ctx) => redactTextIn(text as string, ctx);
    case "apifn.redactUrl": return (ref, ctx) => urlIn(ref as string, ctx, options.base);
    case "apifn.redactBody": return (body, ctx) => redactBodyIn(body as string, ctx, options.contentType);
    case "apifn.redactHeaders": return (headers, ctx) => redactHeaderMap(headers, ctx, options.base);
    default: throw new Error(`apifn driver: ${entry} is not a direct entry`);
  }
}

/**
 * The ApiFn report redactor in `@apifn/core` (`apifn/core/src/redact.ts` on dev, `linear/api-60` at `93b96d34b`
 * with the API-80 repairs; unreleased, since `@apifn/core` 0.3.0 has no redaction), and the collection runner's own redactor
 * (`@apifn/collections` 0.0.8, unchanged on dev).
 */
export const apifnDriver: Driver = {
  product: "apifn",
  mode: "redact",
  entries: ["apifn.redactText", "apifn.redactUrl", "apifn.redactBody", "apifn.redactHeaders", "apifn.collect", "apifn.runCollection"],
  implementation: "@apifn/core 0.4.1 (apifn/core/src/redact.ts on dev = linear/api-60@93b96d34b with API-80, unreleased) and @apifn/collections 0.0.8 (runner)",
  available: async () => true,
  run: async (testCase, input) => {
    const options = (testCase.context?.options ?? {}) as ApiFnOptions;
    const names = options.redactHeaders ?? [];
    if (testCase.entry === "apifn.runCollection") return runReport(input as RunnerInput, options);
    if (testCase.entry === "apifn.collect") {
      const echo = [...testCase.hidden, ...(testCase.safe ?? [])].map((spec) => resolveSpan(input, spec).text).join(" ");
      const value = collect(input as Exchange, echo, options);
      return { output: value, value, details: { unchanged: value === echo } };
    }
    // The public entries are these emitters in a fresh context, except redactText: it also masks the copies of a value it masked.
    const emit = emitter(testCase.entry, options);
    const redact = (one: unknown): unknown => {
      const ctx = contextOf({ redactHeaders: names });
      for (const value of testCase.context?.knownSecrets ?? []) ctx.registry.add(value);
      return testCase.entry === "apifn.redactText" ? redactText(one as string, { redactHeaders: names, registry: ctx.registry }) : emit(one, ctx);
    };
    const outputs = each<unknown>(input).map(redact);
    const value = Array.isArray(input) ? outputs : outputs[0];
    // As the capture test checks a header: each field on its own, in its own context, its value as the input and its own output.
    const fields = (one: unknown): Array<[string, (ctx: Context) => string]> => testCase.entry === "apifn.redactHeaders"
      ? Object.entries(one as Record<string, string>).map(([name, field]) => [field, (ctx) => redactHeaderMap({ [name]: field }, ctx, options.base)[name]!])
      : [[one as string, (ctx) => emit(one, ctx) as string]];
    const details: Record<string, unknown> = {
      provenance: each<unknown>(input).every((one) => fields(one).every(([text, run]) => provenance(text, run, names))),
    };
    if (options.unchanged) details.unchanged = each<unknown>(input).every((one, index) => outputs[index] === one);
    if (options.stable) details.stable = outputs.every((out) => JSON.stringify(redact(out)) === JSON.stringify(out));
    return { output: flatten(value), value, details };
  },
};
