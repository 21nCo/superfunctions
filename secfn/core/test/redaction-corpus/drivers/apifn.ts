import { runCollection } from "../../../../../apifn/collections/src/runner/runner.js";
import type { Collection, HttpClientResponse } from "../../../../../apifn/collections/src/types.js";
import { formDecode, percentDecode } from "../../../../../apifn/core/src/redact-keys.js";
import {
  REDACTED, contextOf, createCredentialRegistry, finalUrl, headerValue, redactBodyIn, redactHeaderMap, redactJsonValue, redactTextIn, urlIn, walkJson,
  type Context, type CredentialRegistry,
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
  /** `false` skips the marker provenance check (`details.provenance`). */
  provenance?: boolean;
  /** What each output is, in input order (`details.expected`); a header map is compared as its JSON. */
  expected?: string[];
  /** Text each output holds, in input order (`details.keeps`). */
  keeps?: Array<string | string[]>;
  /** Text no output holds in any letter case (`details.absent`). */
  absent?: string[];
  /** Report whether each string output, or emitted body, parses as JSON (`details.parses`). */
  parses?: boolean;
  /** Report whether each URL resolves to the same path segments, each as written unless masked or holding a hidden span (`details.segments`). */
  segments?: boolean;
  /** Report whether each output holds this text as often as its input (`details.sameCount`). */
  sameCount?: string;
}

/** One exchange to collect into a registry and then emit, with text that echoes its values later. */
interface Exchange {
  url?: string;
  request?: { url?: string; headers?: unknown; body?: unknown };
  response?: { url?: string; headers?: unknown; body?: unknown; redirects?: Array<{ status: number; url?: string; location?: string }> };
  /** Diagnostic values, collected and emitted as response data. */
  diagnostics?: unknown[];
  echo?: string;
}

/** Values added to a registry, then texts it scrubs; `interleave` is scrubbed after every add. */
interface Sequence { add: string[]; interleave?: string; texts: string[] }

/** A collector input: the headers and optional body of an exchange. */
type Collected = { headers?: Record<string, string>; body?: string };

/** A runner input: the request the collection sends and the response the server returns. */
interface RunnerInput {
  request: { method: string; url: string; headers: Record<string, string>; body?: string };
  response: { status: number; headers: Record<string, string>; body: string };
}

/**
 * The response collector registers what the emitter masks under the weak-name gate; a later echo of the case's own
 * spans is then scrubbed by its registry, as the capture test's weak-name check does. The output is that scrubbed echo.
 */
function collect(exchange: Collected, echo: string, options: ApiFnOptions): string {
  const registry = createCredentialRegistry(options.redactHeaders);
  registry.collectResponse(exchange);
  return registry.scrub(echo);
}

/** Undoes backslash escapes: `\uXXXX`, and any other escaped character as itself. */
const unescaped = (text: string): string =>
  text.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_m, escape: string) => (escape.length === 5 ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : escape));
const DECODERS: Array<(text: string) => string> = [percentDecode, formDecode, unescaped];

/** The text an input can hold a found value as: as written, without tabs and newlines, and decoded up to three times. */
function readings(input: string): string[] {
  let found = [...new Set([input, input.replace(/[\t\n\r]/g, "")])];
  for (let round = 0; round < 3; round += 1) found = [...new Set(found.flatMap((text) => [text, ...DECODERS.map((decode) => decode(text))]))];
  return found;
}

function registryOf(names: readonly string[], known: readonly string[]): CredentialRegistry {
  const registry = createCredentialRegistry(names);
  for (const value of known) registry.add(value);
  return registry;
}

/**
 * The registry's collect-then-scrub over one exchange: everything is collected first, then each field is emitted by
 * its own pass and the echo is scrubbed. A source the registry reports incomplete (it throws) keeps what it collected.
 */
function collectThenScrub(exchange: Exchange, registry: CredentialRegistry, names: readonly string[]): Record<string, unknown> {
  const { url, request, response, diagnostics = [], echo } = exchange;
  const requestUrl = request?.url ?? url;
  const attempt = (work: () => void): void => {
    try {
      work();
    } catch {
      // Incomplete by contract; what was read stays registered.
    }
  };
  if (url !== undefined) attempt(() => registry.collectRequest({ url }));
  if (request) attempt(() => registry.collectRequest({ ...request, url: requestUrl }));
  if (response) attempt(() => registry.collectResponse({ ...response, url: response.url ?? requestUrl }));
  for (const item of diagnostics) attempt(() => registry.collectResponse({ body: [item] }));
  const ctx = contextOf({ registry, redactHeaders: names });
  const link = (ref: string | undefined, base?: string) => (ref === undefined ? undefined : urlIn(ref, ctx, base));
  const body = (value: unknown, headers: unknown) => (typeof value === "string"
    ? redactBodyIn(value, ctx, headers && !Array.isArray(headers) ? headerValue(Object.entries(headers as Record<string, string>), "content-type") : undefined)
    : value === undefined ? undefined : walkJson(value, ctx));
  const fields = (headers: unknown, base?: string) => (headers === undefined ? undefined : redactHeaderMap(headers, ctx, base));
  return {
    url: link(url),
    request: request && { url: link(requestUrl), headers: fields(request.headers, requestUrl), body: body(request.body, request.headers) },
    response: response && {
      url: link(response.url), headers: fields(response.headers, finalUrl(requestUrl, response.redirects ?? [])), body: body(response.body, response.headers),
      redirects: response.redirects?.map((hop) => ({ url: link(hop.url), location: link(hop.location, hop.url) })),
    },
    diagnostics: diagnostics.map((item) => (typeof item === "string" ? redactTextIn(item, ctx) : walkJson(item, ctx))),
    echo: echo === undefined ? undefined : registry.scrub(echo),
  };
}

/** What a header map or an emitted exchange is compared as. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? String(item) : item)));

const parses = (value: unknown): boolean => {
  const emitted = value as { request?: { body?: unknown }; response?: { body?: unknown } } | string;
  const text = typeof emitted === "string" ? emitted : emitted.response?.body ?? emitted.request?.body;
  try {
    JSON.parse(text as string);
    return true;
  } catch {
    return false;
  }
};

/** Segment for segment, the URL an output resolves to is the input's, but for masked segments and those holding a hidden span. */
function sameSegments(input: unknown, output: unknown, base: string | undefined, hidden: readonly string[]): boolean {
  const ref = (one: unknown): string => (typeof one === "string" ? one : (one as { location: string }).location);
  const segments = (one: unknown): string[] => new URL(ref(one), base).pathname.split("/");
  const [before, after] = [segments(input), segments(output)];
  return before.length === after.length && after.every((segment, i) => segment === before[i] || segment.includes(REDACTED)
    || segment.includes(encodeURIComponent(REDACTED)) || hidden.some((text) => before[i].toLowerCase().includes(text.toLowerCase())));
}

/** The per-output facts a case's options ask for. */
function facts(inputs: unknown[], outputs: unknown[], options: ApiFnOptions, hidden: readonly string[]): Record<string, unknown> {
  const texts = outputs.map(textOf);
  const count = (text: string): number => text.split(options.sameCount!).length - 1;
  const details: Record<string, unknown> = {};
  if (options.expected) details.expected = texts.length === options.expected.length && texts.every((text, i) => text === options.expected![i]);
  if (options.keeps) {
    details.keeps = texts.length === options.keeps.length && outputs.every((out, i) => {
      const shown = typeof out === "string" ? out : flatten(out);
      return [options.keeps![i]].flat().every((kept) => shown.includes(kept));
    });
  }
  if (options.absent) {
    const shown = flatten(outputs).toLowerCase();
    details.absent = options.absent.every((text) => !shown.includes(text.toLowerCase()));
  }
  if (options.parses) details.parses = outputs.every(parses);
  if (options.segments) details.segments = outputs.every((out, i) => sameSegments(inputs[i], out, options.base, hidden));
  if (options.sameCount !== undefined) details.sameCount = outputs.every((out, i) => count(out as string) === count(inputs[i] as string));
  return details;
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
    case "apifn.redactJsonValue": return (value, ctx) => redactJsonValue(value, ctx);
    default: throw new Error(`apifn driver: ${entry} is not a direct entry`);
  }
}

/**
 * The ApiFn report redactor in `@apifn/core` (`apifn/core/src/redact.ts` on dev, unchanged since `linear/api-60` at
 * `93b96d34b`; unreleased, since `@apifn/core` 0.3.0 has no redaction), and the collection runner's own redactor
 * (`@apifn/collections` 0.0.8, unchanged on dev).
 */
export const apifnDriver: Driver = {
  product: "apifn",
  mode: "redact",
  entries: [
    "apifn.redactText", "apifn.redactUrl", "apifn.redactBody", "apifn.redactHeaders", "apifn.redactJsonValue",
    "apifn.collect", "apifn.collectThenScrub", "apifn.registry", "apifn.runCollection",
  ],
  implementation: "@apifn/core 0.4.0 (apifn/core/src/redact.ts on dev = linear/api-60@93b96d34b, unreleased) and @apifn/collections 0.0.8 (runner)",
  available: async () => true,
  run: async (testCase, input) => {
    // Every run is synchronous; yield so a long floor run still answers the test runner between cases.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const options = (testCase.context?.options ?? {}) as ApiFnOptions;
    const names = options.redactHeaders ?? [];
    if (testCase.entry === "apifn.runCollection") return runReport(input as RunnerInput, options);
    if (testCase.entry === "apifn.collect") {
      const echo = [...testCase.hidden, ...(testCase.safe ?? [])].map((spec) => resolveSpan(input, spec).text).join(" ");
      const value = collect(input as Collected, echo, options);
      return { output: value, value, details: { unchanged: value === echo } };
    }
    const known = testCase.context?.knownSecrets ?? [];
    const hidden = testCase.hidden.filter((spec): spec is string => typeof spec === "string");
    if (testCase.entry === "apifn.collectThenScrub") {
      const rows = each<Exchange>(input);
      // Each exchange has a registry of its own.
      const outputs = rows.map((one) => collectThenScrub(one, registryOf(names, known), names));
      return { output: flatten(outputs), value: outputs, details: facts(rows, outputs, options, hidden) };
    }
    if (testCase.entry === "apifn.registry") {
      const { add, interleave, texts } = input as Sequence;
      const registry = createCredentialRegistry(names);
      for (const value of add) {
        registry.add(value);
        if (interleave !== undefined) registry.scrub(interleave);
      }
      const outputs = texts.map((text) => registry.scrub(text));
      return { output: flatten(outputs), value: outputs, details: facts(texts, outputs, options, hidden) };
    }
    // The public entries are these emitters in a fresh context (redactText is redactTextIn(text, contextOf(options)), and so on).
    const emit = emitter(testCase.entry, options);
    const registry = known.length ? registryOf(names, known) : undefined;
    const redact = (one: unknown): unknown => emit(one, contextOf({ redactHeaders: names, registry }));
    const outputs = each<unknown>(input).map(redact);
    const value = Array.isArray(input) ? outputs : outputs[0];
    // As the capture test checks a header: each field on its own, in its own context, its value as the input and its own output.
    const fields = (one: unknown): Array<[string, (ctx: Context) => string]> => testCase.entry === "apifn.redactHeaders"
      ? Object.entries(one as Record<string, string>).map(([name, field]) => [field, (ctx) => redactHeaderMap({ [name]: field }, ctx, options.base)[name]!])
      : [[one as string, (ctx) => emit(one, ctx) as string]];
    const details = facts(each<unknown>(input), outputs, options, hidden);
    if (options.provenance !== false) {
      details.provenance = each<unknown>(input).every((one) => fields(one).every(([text, run]) => provenance(text, run, names)));
    }
    if (options.unchanged) details.unchanged = each<unknown>(input).every((one, index) => outputs[index] === one);
    if (options.stable) details.stable = outputs.every((out) => JSON.stringify(redact(out)) === JSON.stringify(out));
    return { output: flatten(value), value, details };
  },
};
