import { runCollection } from "../../../../../apifn/collections/src/runner/runner.js";
import type { Collection, HttpClientResponse } from "../../../../../apifn/collections/src/types.js";
import { formDecode, percentDecode } from "../../../../../apifn/core/src/redact-keys.js";
import {
  REDACTED, WITHHELD, contextOf, createCredentialRegistry, finalUrl, headerValue, redactBodyIn, redactHeaderMap, redactJsonValue, redactText, redactTextIn, readHeaderMap, urlIn, walkJson,
  type Context, type CredentialRegistry,
} from "../../../../../apifn/core/src/redact.js";
import { workInputs, type Work } from "../cases/apifn-families.js";
import { flatten, resolveSpan, type Driver, type DriverRun } from "../evaluate.js";
import type { RedactionCase } from "../schema.js";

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
  /** `absent` reads the output percent-decoded, markers removed. */
  decoded?: boolean;
  /**
   * Report whether each URL resolves to the same path segments, each as written unless masked or holding a hidden span
   * (`details.segments`); `"masked"` excuses only a segment that shows a marker.
   */
  segments?: boolean | "masked";
  /**
   * Per input: whether the emitted body's `value` member (an array body's first) is the marker (`true`) or shows one
   * (`"within"`), or the body is withheld (`details.member`).
   */
  member?: Array<boolean | "within">;
  /** Whether every exchange's collectors finish without reporting it incomplete (`details.complete` says this holds). */
  complete?: boolean;
  /**
   * Report whether each exchange's echo is captured exactly when one of its `controls` captures it (`true`), or whether
   * it and each control scrub to exactly this text, per input (`details.parity`).
   */
  parity?: boolean | string[];
  /** What each exchange's scrubbed echo is (`details.echoed`). */
  echoed?: string[];
  /** Per input, the output field (a dot path) that `keeps` and `expected` read. */
  shown?: string[];
  /** Per input, a pattern its text output matches; "" asks nothing (`details.matches`). */
  matches?: string[];
  /** The source runs the exchange through its `engineReport` helper, so that helper's withholding rule applies. */
  report?: boolean;
  /** Report field paths that must each contain the withholding marker (`details.withheld`). */
  withheld?: string[];
  /** Per input, the values its own registry holds. */
  registers?: string[][];
  /** A response body the registry collects before the run. */
  collected?: string;
  /** Report whether each output holds this text as often as its input (`details.sameCount`). */
  sameCount?: string;
}

/** One exchange to collect into a registry and then emit, with text that echoes its values later. */
interface Exchange {
  url?: string;
  request?: { url?: string; headers?: unknown; body?: unknown };
  response?: { url?: string; headers?: unknown; body?: unknown; redirects?: Array<{ status: number; url?: string; location?: string }> };
  /** A body emitted with the registry and never collected. */
  emit?: string;
  /** Direct-member exchanges on the same side, each collected into a registry of its own, for `details.parity`. */
  controls?: Exchange[];
  /** Diagnostic values, collected and emitted as response data. */
  diagnostics?: unknown[];
  /** A sibling result's error in the same report. */
  siblingError?: string;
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
 *
 * In report mode, a collector that throws, an incomplete header map, or a redirect missing its URL or Location
 * triggers the source helper's withholding rule. The request URL, response body, and both fields of each redirect
 * receive the marker even when missing. An absent request body, header map, exchange URL, response URL, sibling
 * error, or echo remains absent.
 */
function collectThenScrub(exchange: Exchange, registry: CredentialRegistry, names: readonly string[], report = false): Record<string, unknown> {
  const { url, request, response, diagnostics = [], siblingError, echo } = exchange;
  const requestUrl = request?.url ?? url;
  let complete = true;
  const attempt = (work: () => void): void => {
    try {
      work();
    } catch {
      complete = false;
      // Incomplete by contract; what was read stays registered.
    }
  };
  if (url !== undefined) attempt(() => registry.collectRequest({ url }));
  if (request) attempt(() => registry.collectRequest({ ...request, url: requestUrl }));
  if (response) attempt(() => registry.collectResponse({ ...response, url: response.url ?? requestUrl }));
  for (const item of diagnostics) attempt(() => registry.collectResponse({ body: [item] }));
  if (siblingError !== undefined) attempt(() => registry.collectResponse({ body: [siblingError] }));
  const withheld = report && (!complete || [request, response].some((side) => side && !readHeaderMap(side.headers ?? {}).complete)
    || (response?.redirects ?? []).some((hop) => typeof hop.url !== "string" || typeof hop.location !== "string"));
  const ctx = contextOf({ registry, redactHeaders: names });
  const link = (ref: string | undefined, base?: string) => {
    if (ref === undefined) return undefined;
    return withheld ? WITHHELD : urlIn(ref, ctx, base);
  };
  const body = (value: unknown, headers: unknown) => {
    if (value === undefined) return undefined;
    if (withheld) return WITHHELD;
    if (typeof value === "string") {
      const pairs = headers && !Array.isArray(headers) ? Object.entries(headers as Record<string, string>) : [];
      return redactBodyIn(value, ctx, headerValue(pairs, "content-type"));
    }
    return walkJson(value, ctx);
  };
  const fields = (headers: unknown, base?: string) => {
    if (headers === undefined) return undefined;
    if (withheld) return Object.fromEntries(readHeaderMap(headers).headers.map(([name]) => [name, WITHHELD]));
    return redactHeaderMap(headers, ctx, base);
  };
  const diagnostic = (item: unknown) => {
    if (withheld) return WITHHELD;
    return typeof item === "string" ? redactTextIn(item, ctx) : walkJson(item, ctx);
  };
  return {
    complete,
    emitted: exchange.emit === undefined ? undefined : withheld ? WITHHELD : redactBodyIn(exchange.emit, ctx, "application/json"),
    url: link(url),
    request: request && {
      url: withheld ? WITHHELD : link(requestUrl),
      headers: fields(request.headers, requestUrl),
      body: body(request.body, request.headers),
    },
    response: response && {
      url: link(response.url),
      headers: fields(response.headers, finalUrl(requestUrl, response.redirects ?? [])),
      body: withheld ? WITHHELD : body(response.body, response.headers),
      redirects: response.redirects?.map((hop) => ({
        url: withheld ? WITHHELD : link(hop.url),
        location: withheld ? WITHHELD : link(hop.location, hop.url),
      })),
    },
    diagnostics: diagnostics.map(diagnostic),
    sibling: siblingError === undefined ? undefined : { error: diagnostic(siblingError) },
    echo: echo === undefined ? undefined : registry.scrub(echo),
  };
}

function scrubSequence(registry: CredentialRegistry, add: string[], interleave: string | undefined, texts: string[]): string[] {
  for (const value of add) {
    registry.add(value);
    if (interleave !== undefined) registry.scrub(interleave);
  }
  return texts.map((text) => registry.scrub(text));
}

/** What a header map or an emitted exchange is compared as. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? String(item) : item)));

/** The body an output emits: the string itself, or the emitted exchange's own. */
const bodyOf = (value: unknown): unknown => {
  const out = value as { emitted?: unknown; request?: { body?: unknown }; response?: { body?: unknown } } | string;
  return typeof out === "string" ? out : out.emitted ?? out.response?.body ?? out.request?.body;
};

const parses = (value: unknown): boolean => {
  try {
    JSON.parse(bodyOf(value) as string);
    return true;
  } catch {
    return false;
  }
};

/** An emitted or input body's `value` member (an array body's first). */
function memberOf(out: unknown): unknown {
  const parsed = JSON.parse(bodyOf(out) as string) as unknown;
  return ((Array.isArray(parsed) ? parsed[0] : parsed) as { value?: unknown }).value;
}

/** `true` asks for the marker itself. `"within"` also takes a fully masked or withheld body, or a marked member without the input's value. */
function maskedMember(input: unknown, out: unknown, rule: true | "within"): boolean {
  const body = bodyOf(out);
  if (rule === "within" && (body === REDACTED || body === WITHHELD)) return true;
  if (!parses(out)) return false;
  const value = memberOf(out);
  if (rule === true) return value === REDACTED;
  const shown = textOf(value ?? null);
  return shown.includes(REDACTED) && !shown.includes(textOf(memberOf(input)));
}

/** The echo a registry of its own, having collected the exchange, scrubs. */
const echoFrom = (one: Exchange, names: readonly string[]): unknown => collectThenScrub(one, createCredentialRegistry(names), names).echo;

function parity(rows: Exchange[], names: readonly string[], rule: true | string[]): boolean {
  const captured = (one: Exchange): boolean => echoFrom(one, names) !== one.echo;
  return rows.every((one, i) => (rule === true
    ? captured(one) === one.controls!.some(captured)
    : [one, ...one.controls!].every((each) => echoFrom(each, names) === rule[i])));
}

const fieldAt = (out: unknown, path: string): unknown => path.split(".").reduce((at, key) => (at as Record<string, unknown> | undefined)?.[key], out);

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
  const read = options.shown ? outputs.map((out, i) => fieldAt(out, options.shown![i])) : outputs;
  const texts = read.map(textOf);
  const count = (text: string): number => text.split(options.sameCount!).length - 1;
  const details: Record<string, unknown> = {};
  if (options.expected) details.expected = texts.length === options.expected.length && texts.every((text, i) => text === options.expected![i]);
  if (options.keeps) {
    details.keeps = texts.length === options.keeps.length && read.every((out, i) => {
      const shown = typeof out === "string" ? out : flatten(out);
      return [options.keeps![i]].flat().every((kept) => shown.includes(kept));
    });
  }
  if (options.absent) {
    const written = flatten(outputs);
    const shown = (options.decoded ? percentDecode(written.split(REDACTED).join("")) : written).toLowerCase();
    details.absent = options.absent.every((text) => !shown.includes(text.toLowerCase()));
  }
  if (options.parses) details.parses = outputs.every(parses);
  if (options.segments) details.segments = outputs.every((out, i) => sameSegments(inputs[i], out, options.base, options.segments === "masked" ? [] : hidden));
  if (options.member) details.member = outputs.length === options.member.length && outputs.every((out, i) => !options.member![i] || maskedMember(inputs[i], out, options.member![i]));
  if (options.echoed) details.echoed = outputs.length === options.echoed.length && outputs.every((out, i) => (out as { echo?: unknown }).echo === options.echoed![i]);
  if (options.matches) details.matches = outputs.length === options.matches.length && outputs.every((out, i) => new RegExp(options.matches![i]).test(out as string));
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
    // The public function builds its own context from options, so a configured name reaches it only there.
    case "apifn.redactJsonValue": return (value, ctx) => redactJsonValue(value, { redactHeaders: [...(options.redactHeaders ?? [])], registry: ctx.registry });
    default: throw new Error(`apifn driver: ${entry} is not a direct entry`);
  }
}

/** One run of a synchronous entry. */
function execute(testCase: RedactionCase, input: unknown, options: ApiFnOptions): DriverRun {
  const names = options.redactHeaders ?? [];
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
    const outputs = rows.map((one) => collectThenScrub(one, registryOf(names, known), names, options.report));
    const details = facts(rows, outputs, options, hidden);
    if (options.complete !== undefined) details.complete = outputs.every((out) => out.complete === options.complete);
    const withheldPaths = options.withheld;
    if (withheldPaths) details.withheld = outputs.every((out) => withheldPaths.every((path) => fieldAt(out, path) === WITHHELD));
    if (options.parity) details.parity = parity(rows, names, options.parity);
    // The driver's own flags are not part of the redactor's output.
    const emitted = outputs.map(({ complete: _complete, ...out }) => out);
    return { output: flatten(emitted), value: emitted, details };
  }
  if (testCase.entry === "apifn.registry") {
    const { add, interleave, texts } = input as Sequence;
    const outputs = scrubSequence(createCredentialRegistry(names), add, interleave, texts);
    return { output: flatten(outputs), value: outputs, details: facts(texts, outputs, options, hidden) };
  }
  // Standalone text uses the public entry, which also masks copies of values captured in the same text.
  const emit = emitter(testCase.entry, options);
  const shared = known.length || options.collected !== undefined ? registryOf(names, known) : undefined;
  if (options.collected !== undefined) shared!.collectResponse({ headers: { "content-type": "application/json" }, body: options.collected });
  const redact = (one: unknown, index: number): unknown => {
    const registry = options.registers ? registryOf(names, options.registers[index]) : shared;
    return testCase.entry === "apifn.redactText"
      ? redactText(one as string, { redactHeaders: names, registry })
      : emit(one, contextOf({ redactHeaders: names, registry }));
  };
  // A parsed value is one input, a root array included.
  const rows = testCase.entry === "apifn.redactJsonValue" ? [input] : each<unknown>(input);
  const outputs = rows.map(redact);
  const value = rows === input ? outputs : outputs[0];
  // As the capture test checks a header: each field on its own, in its own context, its value as the input and its own output.
  const fields = (one: unknown): Array<[string, (ctx: Context) => string]> => testCase.entry === "apifn.redactHeaders"
    ? Object.entries(one as Record<string, string>).map(([name, field]) => [field, (ctx) => redactHeaderMap({ [name]: field }, ctx, options.base)[name]!])
    : [[one as string, (ctx) => emit(one, ctx) as string]];
  const details = facts(rows, outputs, options, hidden);
  // Marker provenance compares text, so it does not apply to a parsed value.
  if (options.provenance !== false && testCase.entry !== "apifn.redactJsonValue") {
    details.provenance = rows.every((one) => fields(one).every(([text, run]) => provenance(text, run, names)));
  }
  if (options.unchanged) details.unchanged = rows.every((one, index) => outputs[index] === one);
  if (options.stable) details.stable = outputs.every((out, index) => JSON.stringify(redact(out, index)) === JSON.stringify(out));
  return { output: flatten(value), value, details };
}

/** The redactor operation a work block times, its setup done here, outside the timing. */
function operation(testCase: RedactionCase, input: unknown, options: ApiFnOptions, only: Work["only"]): () => void {
  const names = options.redactHeaders ?? [];
  const known = testCase.context?.knownSecrets ?? [];
  if (testCase.entry === "apifn.registry") {
    const { add, interleave, texts } = input as Sequence;
    return () => void scrubSequence(createCredentialRegistry(names), add, interleave, texts);
  }
  const registry = known.length || testCase.entry === "apifn.collectThenScrub" ? registryOf(names, known) : undefined;
  if (testCase.entry === "apifn.collectThenScrub") {
    const exchange = input as Exchange;
    if (!only) return () => void collectThenScrub(exchange, registry!, names, options.report);
    return () => {
      try {
        if (only === "request") registry!.collectRequest(exchange.request!);
        else registry!.collectResponse(exchange.response!);
      } catch {
        // Incomplete by contract; only the time matters here.
      }
    };
  }
  const emit = emitter(testCase.entry, options);
  if (testCase.entry === "apifn.redactText") return () => void redactText(input as string, { redactHeaders: names, registry });
  return () => void emit(input, contextOf({ redactHeaders: names, registry }));
}

/**
 * The source's work checks: each row at eight times the size takes under 24 times as long (linear work gives about 8,
 * quadratic about 64). Load only adds time, so the smaller size counts its fastest of three runs, and the larger one
 * passes on any of up to five.
 */
function linear(testCase: RedactionCase, options: ApiFnOptions, { sizes: [small, big], at, only }: Work): boolean {
  const elapsed = (input: unknown): number => {
    const run = operation(testCase, input, options, only);
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  const larger = each(at(big));
  const scales = (row: unknown, bigger: unknown): boolean => {
    elapsed(row); // warm-up
    const base = Math.max(0.05, Math.min(elapsed(row), elapsed(row), elapsed(row)));
    return [0, 1, 2, 3, 4].some(() => elapsed(bigger) / base < 24);
  };
  return each(at(small)).every((row, i) => scales(row, larger[i]));
}

/**
 * The ApiFn report redactor in `@apifn/core` (`apifn/core/src/redact.ts` on dev, `linear/api-60` at `93b96d34b`
 * with the API-80 repairs; unreleased, since `@apifn/core` 0.3.0 has no redaction), and the collection runner's own redactor
 * (`@apifn/collections` 0.0.8, unchanged on dev).
 */
export const apifnDriver: Driver = {
  product: "apifn",
  mode: "redact",
  entries: [
    "apifn.redactText", "apifn.redactUrl", "apifn.redactBody", "apifn.redactHeaders", "apifn.redactJsonValue",
    "apifn.collect", "apifn.collectThenScrub", "apifn.registry", "apifn.runCollection",
  ],
  implementation: "@apifn/core 0.4.1 (apifn/core/src/redact.ts on dev = linear/api-60@93b96d34b with API-80, unreleased) and @apifn/collections 0.0.8 (runner)",
  available: async () => true,
  run: async (testCase, input) => {
    // Every run is synchronous; yield so a long floor run still answers the test runner between cases.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const options = (testCase.context?.options ?? {}) as ApiFnOptions;
    if (testCase.entry === "apifn.runCollection") return runReport(input as RunnerInput, options);
    const run = execute(testCase, input, options);
    const work = workInputs.get(testCase.id);
    if (work) run.details = { ...run.details, linear: linear(testCase, options, work) };
    return run;
  },
};
