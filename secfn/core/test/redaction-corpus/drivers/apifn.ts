import { runCollection } from "../../../../../apifn/collections/src/runner/runner.js";
import type { Collection, HttpClientResponse } from "../../../../../apifn/collections/src/types.js";
import { listLength, READ_CAP } from "../../../../../apifn/core/src/header-map.js";
import { formDecode, percentDecode } from "../../../../../apifn/core/src/redact-keys.js";
import { View } from "../../../../../apifn/core/src/redact-text.js";
import {
  REDACTED, WITHHELD, contextOf, createCredentialRegistry, danglingPrefix, finalUrl, headerValue, redactBodyIn, redactHeaderMap, redactJsonValue, redactText, redactTextIn, readHeaderMap, urlIn, walkJson,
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
  /** Per-row bases for batched URL or header cases. */
  bases?: string[];
  /** The body's Content-Type. */
  contentType?: string;
  /** Report whether a second pass over the output changes nothing (`details.stable`); boolean[] selects per row. */
  stable?: boolean | boolean[];
  /** Report whether the output equals the input exactly (`details.unchanged`). */
  unchanged?: boolean;
  /** `false` skips the marker provenance check (`details.provenance`). */
  provenance?: boolean;
  /** What each output is, in input order (`details.expected`); a header map is compared as its JSON. */
  expected?: string[];
  /** Text each output holds, in input order (`details.keeps`). */
  keeps?: Array<string | string[]>;
  /** `keeps` reads the output percent-decoded up to three times (with `+` as space). */
  decodedKeeps?: boolean;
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
  /** Per input, batches of values (strings or numbers) added to its registry with a scrub between batches. */
  registerBatches?: Array<Array<Array<string | number>>>;
  /** A response body the registry collects before the run. */
  collected?: string;
  /** Report whether each output holds this text as often as its input (`details.sameCount`). */
  sameCount?: string;
  /** Upstream truncation limit for `danglingPrefix` trimming on a clipped response body. */
  bodyLimit?: number;
  /** Caller-reported lost provenance for report-level withholding. */
  provenanceIncomplete?: boolean;
  /** Check that a registry sequence's level count stays logarithmic and matches a one-batch registry (`details.levels`). */
  levels?: boolean;
  /** Check that `finalUrl(requestUrl, redirects)` throws on every exchange (`details.finalUrlThrows`). */
  finalUrlThrows?: boolean;
  /** Check that each exchange either failed closed (`!complete`) or captured its echo (`details.eitherCompleteOrEchoed`). */
  eitherCompleteOrEchoed?: boolean;
  /** Run each exchange's `verify()` callback after collection (`details.verified`). */
  verified?: boolean;
}

interface ReportMeta {
  collection?: string;
  environment?: string;
  itemName?: string;
  itemPath?: string;
  name?: string;
  path?: string;
  error?: string;
  summary?: unknown;
  metadata?: unknown;
  results?: unknown;
  extra?: unknown[];
  counts?: Record<string, unknown>;
}

interface RunSpec {
  redactHeaders?: string[];
  named?: Array<Record<string, unknown>>;
  exchanges?: Exchange[];
  reportMeta?: ReportMeta;
  /** Joins the previous open run's registry (overlapping runs on one reporter). */
  sharedWithPrevious?: boolean;
  /** Leaves this run open (abandoned) without completing it. */
  abandoned?: boolean;
  /** Simulates `onComplete` throwing while logging; clears buffered results afterwards. */
  throwOnComplete?: boolean;
}

/** One exchange to collect into a registry and then emit, with text that echoes its values later. */
interface Exchange {
  url?: string;
  request?: { url?: string; headers?: unknown; body?: unknown; details?: unknown };
  response?: { url?: string; headers?: unknown; body?: unknown; size?: number; incomplete?: boolean; redirects?: unknown; details?: unknown };
  /** A body emitted with the registry and never collected. */
  emit?: string;
  /** A parsed value emitted through `walkJson` after collection (e.g. a fresh copy after a getter throw). */
  emitValue?: unknown;
  /** Direct-member exchanges on the same side, each collected into a registry of its own, for `details.parity`. */
  controls?: Exchange[];
  /** Diagnostic values, collected and emitted as response data. */
  diagnostics?: unknown[];
  /** Named values (environment variables, overrides) collected via `registry.collectNamed`. */
  named?: Array<Record<string, unknown>>;
  /** Report-level metadata fields and extra nodes. */
  reportMeta?: ReportMeta;
  /** Additional exchanges sharing the same report registry. */
  results?: Exchange[];
  /** Multi-run lifecycle sequence (sequential, concurrent, or abandoned runs on one reporter). */
  runs?: RunSpec[];
  /** A sibling result's error in the same report. */
  siblingError?: string;
  echo?: string;
  /** Runtime builder called with the live registry (re-entrant getters, large cap arrays). */
  prepare?: (registry: CredentialRegistry) => Partial<Exchange>;
  /** Post-collection assertion hook (read counts, re-entry throw check). */
  verify?: () => boolean;
}

/** Values added to a registry, then texts it scrubs; `interleave` is scrubbed after every add or batch. */
interface Sequence { add?: string[]; batches?: Array<Array<string | number>>; interleave?: string; texts: string[] }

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

function registryOf(names: readonly string[], known: readonly unknown[]): CredentialRegistry {
  const registry = createCredentialRegistry(names);
  for (const value of known) registry.add(value);
  return registry;
}

function registryFromBatches(names: readonly string[], batches: ReadonlyArray<ReadonlyArray<string | number>>): CredentialRegistry {
  const registry = createCredentialRegistry(names);
  for (const batch of batches) {
    for (const value of batch) registry.add(value);
    registry.scrub("x");
  }
  return registry;
}

/** Safely reads an untrusted list (proxy, huge/non-integer length, throwing slots) up to `cap`, marking incomplete on any fault. */
function safeList(list: unknown, cap: number, onFault: () => void): unknown[] {
  if (!list || typeof list !== "object") { onFault(); return []; }
  const { count, complete } = listLength(list);
  if (!complete || count > cap) onFault();
  const limit = Math.min(count, cap);
  const items: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      items.push((list as Record<number, unknown>)[i]);
    } catch {
      onFault();
    }
  }
  return items;
}

/** Safely collects an arbitrary object's own enumerable properties (including `__proto__`) one descriptor at a time. */
function safeCollectNode(node: unknown, registry: CredentialRegistry, onFault: () => void, budget: { left: number }): void {
  if (node === null || node === undefined || typeof node !== "object") {
    if (typeof node === "string") try { registry.collectResponse({ body: [node] }); } catch { onFault(); }
    return;
  }
  if (budget.left <= 0) { onFault(); return; }
  // Fast check for revoked proxy or unreadable keys.
  let keys: Array<string | symbol>;
  try {
    keys = Reflect.ownKeys(node);
  } catch {
    onFault();
    return;
  }
  if (Array.isArray(node)) {
    const len = listLength(node);
    if (!len.complete || len.count > Math.min(budget.left, READ_CAP)) { onFault(); return; }
    budget.left -= len.count;
    try {
      registry.collectResponse({ body: [node] });
      return;
    } catch {
      onFault();
    }
    const items = safeList(node, len.count, onFault);
    for (const item of items) {
      try {
        registry.collectResponse({ body: [item] });
      } catch {
        onFault();
        if (item && typeof item === "object") safeCollectNode(item, registry, onFault, budget);
      }
    }
    return;
  }
  // Collect whole object first via dev's own walker; on a descriptor/proxy fault, fall back to per-property reads so readable siblings are kept.
  try {
    if (keys.length > budget.left) { onFault(); return; }
    budget.left -= keys.length;
    registry.collectResponse({ body: [node] });
    return;
  } catch {
    onFault();
  }
  // If every own descriptor is readable, `collectResponse` already walked all readable members (including accessors) once.
  const hasUnreadableDescriptor = keys.some((key) => {
    if (typeof key === "symbol") return false;
    try { Reflect.getOwnPropertyDescriptor(node, key); return false; } catch { return true; }
  });
  if (!hasUnreadableDescriptor) return;
  for (const key of keys) {
    if (typeof key === "symbol") continue;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Reflect.getOwnPropertyDescriptor(node, key);
    } catch {
      onFault();
      continue;
    }
    if (!desc?.enumerable) continue;
    let value: unknown;
    try {
      value = "value" in desc ? desc.value : desc.get?.call(node);
    } catch {
      onFault();
      continue;
    }
    try {
      registry.collectResponse({ body: [{ [key]: value }] });
    } catch {
      onFault();
      if (value && typeof value === "object") safeCollectNode(value, registry, onFault, budget);
    }
  }
}

/** Applies upstream truncation trimming via dev's `danglingPrefix` when the body was clipped or exceeds `limit`. */
function trimClipped(text: string, limit: number, size: number | undefined, registry: CredentialRegistry): string {
  const bytes = Buffer.byteLength(text, "utf8");
  const clipped = (size !== undefined && size > bytes) || (Number.isFinite(limit) && bytes > limit);
  if (!clipped) return text;
  const cut = Number.isFinite(limit) && bytes > limit ? Buffer.from(text, "utf8").subarray(0, limit).toString("utf8") : text;
  return cut.slice(0, cut.length - danglingPrefix(registry, cut));
}

/** Collects one exchange into `registry`, returning whether all reads completed cleanly. */
function collectExchange(rawExchange: Exchange, registry: CredentialRegistry, budget: { left: number }): boolean {
  const exchange = rawExchange.prepare ? { ...rawExchange, ...rawExchange.prepare(registry) } : rawExchange;
  const { url, request, response, diagnostics = [], named = [], reportMeta, siblingError } = exchange;
  let complete = true;
  const fault = () => { complete = false; };
  const attempt = (work: () => void): void => {
    try {
      work();
    } catch {
      complete = false;
    }
  };
  for (const bag of named) attempt(() => registry.collectNamed(bag));
  const hasOwnUrl = url !== undefined;
  const requestUrl = hasOwnUrl ? url : undefined;
  if (url !== undefined) attempt(() => registry.collectRequest({ url }));
  if (request) {
    // Pass `request` directly when `url` is not overridden so getters on `request` run inside `collectRequest`.
    attempt(() => registry.collectRequest(hasOwnUrl ? { ...request, url: requestUrl } : request));
    if (request.details !== undefined) safeCollectNode(request.details, registry, fault, budget);
  }
  if (response) {
    const hasOwn = (obj: object, prop: string) => {
      try {
        const d = Reflect.getOwnPropertyDescriptor(obj, prop);
        return d !== undefined && "value" in d;
      } catch { return false; }
    };
    if (hasOwn(response, "incomplete") && response.incomplete) fault();
    // Validate redirects list length safely when redirects is a plain data property; getters run inside `collectResponse`.
    const redirectsDesc = (() => {
      try { return Reflect.getOwnPropertyDescriptor(response, "redirects"); } catch { fault(); return undefined; }
    })();
    const redirectsVal = redirectsDesc && "value" in redirectsDesc ? redirectsDesc.value : undefined;
    if (redirectsVal !== undefined && redirectsVal !== null && typeof redirectsVal === "object") {
      const len = listLength(redirectsVal);
      if (!len.complete || len.count > 100_000) {
        fault();
        attempt(() => registry.collectResponse({ ...response, redirects: undefined, ...(hasOwnUrl && !hasOwn(response, "url") ? { url: requestUrl } : {}) }));
      } else {
        const before = complete;
        attempt(() => registry.collectResponse(hasOwnUrl && !hasOwn(response, "url") ? { ...response, url: requestUrl } : response));
        if (!complete && before && Array.isArray(redirectsVal)) {
          for (const hop of safeList(redirectsVal, 100_000, fault)) {
            if (hop && typeof hop === "object") attempt(() => registry.collectResponse({ redirects: [hop] }));
          }
        }
      }
    } else {
      attempt(() => registry.collectResponse(hasOwnUrl && !hasOwn(response, "url") ? { ...response, url: requestUrl } : response));
    }
    if (hasOwn(response, "details") && response.details !== undefined) safeCollectNode(response.details, registry, fault, budget);
  }
  for (const item of diagnostics) {
    try {
      if (item && typeof item === "object" && Array.isArray(item)) {
        const len = listLength(item);
        if (!len.complete || len.count > 100_000) { fault(); continue; }
        // Only walk slot-by-slot when an element slot itself is an accessor/unreadable (e.g. throwing index 0).
        let hasSlotAccessor = false;
        for (let i = 0; i < len.count; i += 1) {
          try {
            const d = Reflect.getOwnPropertyDescriptor(item, i);
            if (d && !("value" in d)) { hasSlotAccessor = true; break; }
          } catch { hasSlotAccessor = true; break; }
        }
        if (hasSlotAccessor) {
          fault();
          for (const elem of safeList(item, len.count, fault)) {
            if (elem !== undefined) attempt(() => registry.collectResponse({ body: [elem] }));
          }
          continue;
        }
      }
      registry.collectResponse({ body: [item] });
    } catch {
      fault();
    }
  }
  if (reportMeta) {
    for (const key of ["summary", "metadata", "results"] as const) {
      let val: unknown;
      try { val = reportMeta[key]; } catch { fault(); continue; }
      if (val !== undefined) safeCollectNode(val, registry, fault, budget);
    }
    for (const extra of reportMeta.extra ?? []) safeCollectNode(extra, registry, fault, budget);
  }
  if (siblingError !== undefined) attempt(() => registry.collectResponse({ body: [siblingError] }));
  return complete;
}

/**
 * The registry's collect-then-scrub over one exchange (or a multi-result report / multi-run lifecycle): everything is
 * collected first, then each field is emitted by its own pass and the echo is scrubbed. A source the registry reports
 * incomplete (it throws) keeps what it collected.
 *
 * In report mode, a collector that throws, an incomplete header map, a redirect missing its URL or Location, an
 * incomplete response, or caller-reported `provenanceIncomplete` triggers the source helper's withholding rule.
 */
function collectThenScrub(
  exchange: Exchange, registry: CredentialRegistry, names: readonly string[], report = false,
  options: Pick<ApiFnOptions, "bodyLimit" | "provenanceIncomplete"> = {},
): Record<string, unknown> {
  if (exchange.runs) {
    let activeRegistry: CredentialRegistry | undefined;
    let activeNames: string[] = [...names];
    let openRuns = 0;
    const runOutputs: Array<Record<string, unknown>> = [];
    for (const run of exchange.runs) {
      const runNames = run.redactHeaders ?? [];
      if (run.sharedWithPrevious && activeRegistry) {
        activeNames = [...new Set([...activeNames, ...runNames])];
        const merged = createCredentialRegistry(activeNames);
        // Re-collect prior exchanges into the widened registry if headers changed.
        if (runNames.length > 0 && runNames.some((n) => !names.includes(n))) activeRegistry = merged;
      } else if (!run.sharedWithPrevious) {
        activeNames = [...new Set([...names, ...runNames])];
        activeRegistry = createCredentialRegistry(activeNames);
      }
      openRuns += 1;
      const current = activeRegistry ?? createCredentialRegistry(activeNames);
      const budget = { left: 100_000 };
      let complete = true;
      for (const bag of run.named ?? []) {
        try { current.collectNamed(bag); } catch { complete = false; }
      }
      for (const ex of run.exchanges ?? []) {
        if (!collectExchange(ex, current, budget)) complete = false;
      }
      if (run.reportMeta) {
        if (!collectExchange({ reportMeta: run.reportMeta }, current, budget)) complete = false;
      }
      if (run.abandoned) continue;
      const withheld = report && (!complete || options.provenanceIncomplete === true);
      const ctx = contextOf({ registry: current, redactHeaders: activeNames });
      const meta = run.reportMeta;
      const emittedExchanges = (run.exchanges ?? []).map((ex) => {
        if (run.throwOnComplete) return { dropped: true };
        return emitExchange(ex, current, ctx, withheld, options.bodyLimit);
      });
      runOutputs.push({
        complete,
        collection: meta?.collection === undefined ? undefined : withheld ? undefined : redactTextIn(meta.collection, ctx),
        environment: meta?.environment === undefined ? undefined : withheld ? undefined : redactTextIn(meta.environment, ctx),
        itemName: meta?.itemName === undefined ? undefined : withheld ? undefined : redactTextIn(meta.itemName, ctx),
        itemPath: meta?.itemPath === undefined ? undefined : withheld ? undefined : redactTextIn(meta.itemPath, ctx),
        counts: meta?.counts,
        exchanges: emittedExchanges,
      });
      openRuns = Math.max(0, openRuns - 1);
      if (openRuns === 0) activeRegistry = undefined;
    }
    return { complete: runOutputs.every((r) => r.complete !== false), runs: runOutputs };
  }

  const budget = { left: 100_000 };
  let complete = collectExchange(exchange, registry, budget);
  for (const child of exchange.results ?? []) {
    if (!collectExchange(child, registry, budget)) complete = false;
  }
  const verified = exchange.verify ? exchange.verify() : true;
  const hasIncompleteSide = (ex: Exchange): boolean => {
    const sides = [ex.request, ex.response];
    if (sides.some((side) => side && !readHeaderMap(side.headers ?? {}).complete)) return true;
    const redirects = (() => {
      try {
        const d = ex.response ? Reflect.getOwnPropertyDescriptor(ex.response, "redirects") : undefined;
        return d && "value" in d ? d.value : undefined;
      } catch { return null; }
    })();
    if (redirects !== undefined && redirects !== null) {
      if (!Array.isArray(redirects)) return true;
      try {
        if (redirects.some((hop) => typeof (hop as { url?: unknown })?.url !== "string" || typeof (hop as { location?: unknown })?.location !== "string")) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  const withheld = report && (
    !complete || options.provenanceIncomplete === true || hasIncompleteSide(exchange)
    || (exchange.results ?? []).some(hasIncompleteSide)
  );
  const ctx = contextOf({ registry, redactHeaders: names });
  const base = emitExchange(exchange, registry, ctx, withheld, options.bodyLimit);
  if (exchange.results) {
    base.results = exchange.results.map((child) => emitExchange(child, registry, ctx, withheld, options.bodyLimit));
  }
  return { complete, verified, ...base };
}

function emitExchange(
  exchange: Exchange, registry: CredentialRegistry, ctx: Context, withheld: boolean, bodyLimit: number | undefined,
): Record<string, unknown> {
  const { url, request, response, diagnostics = [], reportMeta, siblingError, echo } = exchange;
  const requestUrl = (() => {
    try { return request?.url ?? url; } catch { return undefined; }
  })();
  const link = (ref: unknown, base?: string) => {
    if (ref === undefined) return undefined;
    if (withheld || typeof ref !== "string") return WITHHELD;
    return urlIn(ref, ctx, base);
  };
  const body = (value: unknown, headers: unknown, size?: number) => {
    if (value === undefined) return undefined;
    if (withheld) return WITHHELD;
    if (typeof value === "string") {
      const pairs = headers && !Array.isArray(headers) ? Object.entries(headers as Record<string, string>) : [];
      const out = redactBodyIn(value, ctx, headerValue(pairs, "content-type"));
      return bodyLimit === undefined ? out : trimClipped(out, bodyLimit, size, registry);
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
  const safeRedirects = (() => {
    if (!response) return undefined;
    let raw: unknown;
    try { raw = response.redirects; } catch { return undefined; }
    if (!Array.isArray(raw)) return undefined;
    const len = listLength(raw);
    if (!len.complete || len.count > 100_000) return undefined;
    const out: Array<{ url: unknown; location: unknown }> = [];
    for (let i = 0; i < len.count; i += 1) {
      try {
        const hop = raw[i] as { url?: unknown; location?: unknown } | null | undefined;
        const hopUrl = hop && typeof hop === "object" ? hop.url : undefined;
        const hopLoc = hop && typeof hop === "object" ? hop.location : undefined;
        out.push({
          url: withheld ? WITHHELD : link(hopUrl),
          location: withheld ? WITHHELD : link(hopLoc, typeof hopUrl === "string" ? hopUrl : undefined),
        });
      } catch {
        out.push({ url: WITHHELD, location: WITHHELD });
      }
    }
    return out;
  })();
  const responseFinalBase = (() => {
    if (!response || withheld) return undefined;
    const baseUrl = requestUrl ?? (() => { try { return typeof response.url === "string" ? response.url : undefined; } catch { return undefined; } })();
    try {
      const raw = response.redirects;
      return Array.isArray(raw) && listLength(raw).complete ? finalUrl(baseUrl, raw) : baseUrl;
    } catch {
      return baseUrl;
    }
  })();
  const out: Record<string, unknown> = {
    emitted: exchange.emit !== undefined
      ? (withheld ? WITHHELD : redactBodyIn(exchange.emit, ctx, "application/json"))
      : exchange.emitValue !== undefined
        ? (withheld ? WITHHELD : walkJson(exchange.emitValue, ctx))
        : undefined,
    url: link(url),
    request: request && {
      url: withheld ? WITHHELD : link(requestUrl),
      headers: fields(request.headers, typeof requestUrl === "string" ? requestUrl : undefined),
      body: body(request.body, request.headers),
    },
    response: response && {
      url: link(response.url),
      headers: fields(response.headers, typeof responseFinalBase === "string" ? responseFinalBase : undefined),
      body: withheld ? WITHHELD : body(response.body, response.headers, response.size),
      redirects: safeRedirects,
    },
    diagnostics: diagnostics.map(diagnostic),
    sibling: siblingError === undefined ? undefined : { error: diagnostic(siblingError) },
    echo: echo === undefined ? undefined : registry.scrub(echo),
  };
  if (reportMeta) {
    out.reportMeta = {
      collection: reportMeta.collection === undefined || withheld ? undefined : redactTextIn(reportMeta.collection, ctx),
      environment: reportMeta.environment === undefined || withheld ? undefined : redactTextIn(reportMeta.environment, ctx),
      itemName: reportMeta.itemName === undefined || withheld ? undefined : redactTextIn(reportMeta.itemName, ctx),
      itemPath: reportMeta.itemPath === undefined || withheld ? undefined : redactTextIn(reportMeta.itemPath, ctx),
      name: reportMeta.name === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.name, ctx),
      path: reportMeta.path === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.path, ctx),
      error: reportMeta.error === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.error, ctx),
      counts: reportMeta.counts,
    };
  }
  return out;
}

function scrubSequence(registry: CredentialRegistry, sequence: Sequence): { outputs: string[]; count: number } {
  let count = 0;
  if (sequence.batches) {
    for (const batch of sequence.batches) {
      for (const value of batch) { registry.add(value); count += 1; }
      if (sequence.interleave !== undefined) registry.scrub(sequence.interleave);
    }
  } else {
    for (const value of sequence.add ?? []) {
      registry.add(value);
      count += 1;
      if (sequence.interleave !== undefined) registry.scrub(sequence.interleave);
    }
  }
  return { outputs: sequence.texts.map((text) => registry.scrub(text)), count };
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

const decodedThree = (text: string): string => {
  let out = text;
  for (let k = 0; k < 3; k += 1) {
    try { out = decodeURIComponent(out.replace(/\+/g, " ")); } catch { /* keep */ }
  }
  return out;
};

/** The per-output facts a case's options ask for. */
function facts(inputs: unknown[], outputs: unknown[], options: ApiFnOptions, hidden: readonly string[]): Record<string, unknown> {
  const read = options.shown ? outputs.map((out, i) => fieldAt(out, options.shown![i])) : outputs;
  const texts = read.map(textOf);
  const count = (text: string): number => text.split(options.sameCount!).length - 1;
  const details: Record<string, unknown> = {};
  if (options.expected) details.expected = texts.length === options.expected.length && texts.every((text, i) => text === options.expected![i]);
  if (options.keeps) {
    details.keeps = texts.length === options.keeps.length && read.every((out, i) => {
      const raw = typeof out === "string" ? out : flatten(out);
      const shown = options.decodedKeeps ? decodedThree(raw) : raw;
      return [options.keeps![i]].flat().every((kept) => shown.includes(kept));
    });
  }
  if (options.absent) {
    const written = flatten(outputs);
    const shown = (options.decoded ? decodedThree(written.split(REDACTED).join("")) : written).toLowerCase();
    details.absent = options.absent.every((text) => !shown.includes(text.toLowerCase()));
  }
  if (options.parses) details.parses = outputs.every(parses);
  if (options.segments) details.segments = outputs.every((out, i) => sameSegments(inputs[i], out, options.base, options.segments === "masked" ? [] : hidden));
  if (options.member) details.member = outputs.length === options.member.length && outputs.every((out, i) => !options.member![i] || maskedMember(inputs[i], out, options.member![i]));
  if (options.echoed) details.echoed = outputs.length === options.echoed.length && outputs.every((out, i) => (out as { echo?: unknown }).echo === options.echoed![i]);
  if (options.matches) details.matches = outputs.length === options.matches.length && outputs.every((out, i) => new RegExp(options.matches![i]).test(textOf(read[i])));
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
    const outputs = rows.map((one) => collectThenScrub(one, registryOf(names, known), names, options.report, options));
    const details = facts(rows, outputs, options, hidden);
    if (options.complete !== undefined) details.complete = outputs.every((out) => out.complete === options.complete);
    const withheldPaths = options.withheld;
    if (withheldPaths) details.withheld = outputs.every((out) => withheldPaths.every((path) => fieldAt(out, path) === WITHHELD));
    if (options.parity) details.parity = parity(rows, names, options.parity);
    if (options.eitherCompleteOrEchoed) {
      details.eitherCompleteOrEchoed = outputs.every((out) => out.complete === false || out.echo === `echo ${REDACTED}`);
    }
    if (options.finalUrlThrows) {
      details.finalUrlThrows = rows.every((one) => {
        try {
          finalUrl(one.request?.url ?? one.url ?? "https://h.example.test/start", one.response?.redirects as readonly unknown[]);
          return false;
        } catch {
          return true;
        }
      });
    }
    if (options.verified) details.verified = outputs.every((out) => out.verified !== false);
    if (options.stable === true) {
      details.stable = outputs.every((out, index) => {
        const res = out.response as { body?: string } | undefined;
        if (!res || typeof res.body !== "string") return true;
        const again = collectThenScrub(
          { ...rows[index], response: { ...rows[index].response, body: res.body } },
          registryOf(names, known), names, options.report, options,
        );
        return (again.response as { body?: string } | undefined)?.body === res.body;
      });
    }
    // The driver's own flags are not part of the redactor's output.
    const emitted = outputs.map(({ complete: _complete, verified: _verified, ...out }) => out);
    return { output: flatten(emitted), value: emitted, details };
  }
  if (testCase.entry === "apifn.registry") {
    const rows = each<Sequence>(input);
    const allOutputs: string[] = [];
    let levelsOk = true;
    for (const seq of rows) {
      const registry = createCredentialRegistry(names);
      const { outputs, count } = scrubSequence(registry, seq);
      allOutputs.push(...outputs);
      if (options.levels) {
        const levelCount = ((registry as unknown as { levels?: unknown[] }).levels ?? []).length;
        const flat = seq.batches ? seq.batches.flat() : (seq.add ?? []);
        const once = createCredentialRegistry(names);
        const onceOut = scrubSequence(once, { batches: [flat], interleave: seq.interleave, texts: seq.texts }).outputs;
        if (levelCount > Math.ceil(Math.log2(Math.max(count, 1))) + 2 || JSON.stringify(outputs) !== JSON.stringify(onceOut)) levelsOk = false;
      }
    }
    const texts = rows.flatMap((seq) => seq.texts);
    const details = facts(texts, allOutputs, options, hidden);
    if (options.levels) details.levels = levelsOk;
    return { output: flatten(allOutputs), value: allOutputs, details };
  }
  // Standalone text uses the public entry, which also masks copies of values captured in the same text.
  const emit = emitter(testCase.entry, options);
  const shared = known.length || options.collected !== undefined ? registryOf(names, known) : undefined;
  if (options.collected !== undefined) shared!.collectResponse({ headers: { "content-type": "application/json" }, body: options.collected });
  const redact = (one: unknown, index: number): unknown => {
    const registry = options.registerBatches
      ? registryFromBatches(names, options.registerBatches[index])
      : options.registers ? registryOf(names, options.registers[index]) : shared;
    const rowBase = options.bases ? options.bases[index] : options.base;
    if (testCase.entry === "apifn.redactText") return redactText(one as string, { redactHeaders: names, registry });
    const rowEmit = options.bases ? emitter(testCase.entry, { ...options, base: rowBase }) : emit;
    return rowEmit(one, contextOf({ redactHeaders: names, registry }));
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
  if (options.stable) {
    const check = Array.isArray(options.stable) ? options.stable : rows.map(() => true);
    details.stable = outputs.every((out, index) => !check[index] || JSON.stringify(redact(out, index)) === JSON.stringify(out));
  }
  return { output: flatten(value), value, details };
}

/** The redactor operation a work block times, its setup done here, outside the timing. */
function operation(testCase: RedactionCase, input: unknown, options: ApiFnOptions, only: Work["only"]): () => void {
  const names = options.redactHeaders ?? [];
  const known = testCase.context?.knownSecrets ?? [];
  if (testCase.entry === "apifn.registry") {
    const seq = input as Sequence;
    return () => void scrubSequence(createCredentialRegistry(names), seq);
  }
  const registry = known.length || testCase.entry === "apifn.collectThenScrub" ? registryOf(names, known) : undefined;
  if (testCase.entry === "apifn.collectThenScrub") {
    const exchange = input as Exchange;
    if (!only) return () => void collectThenScrub(exchange, registry!, names, options.report, options);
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

/** Deterministic URL-parse character count (L2130). */
function urlChars(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  const count = (row: unknown): number => {
    const run = operation(testCase, row, options, work.only);
    const Original = globalThis.URL;
    let chars = 0;
    globalThis.URL = class extends Original {
      constructor(url: string | URL, base?: string | URL) { chars += String(url).length; super(url, base); }
    } as typeof URL;
    try { run(); } finally { globalThis.URL = Original; }
    return chars;
  };
  const [smallRows, bigRows, plainRows] = [each(work.at(work.sizes[0])), each(work.at(work.sizes[1])), each(work.plain!(work.sizes[1]))];
  return smallRows.every((row, i) => {
    const [s, l, p] = [count(row), count(bigRows[i]), count(plainRows[i])];
    return l / s < 4.5 && l / p < 5;
  });
}

/** Deterministic View character count (L3176). */
function viewChars(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  const measure = (row: unknown): { chars: number; over: boolean } => {
    const run = operation(testCase, row, options, work.only);
    const url = typeof row === "string" ? row : typeof (row as Record<string, unknown>).location === "string"
      ? (row as { location: string }).location : typeof (row as Record<string, unknown>).referer === "string"
        ? (row as { referer: string }).referer : String((row as Exchange).request?.url ?? "");
    const cap = 200 * url.length;
    let [chars, over] = [0, false];
    const origJoin = View.join;
    const origStub = View.stub;
    const origSlice = View.prototype.slice;
    const track = (view: View): View => {
      chars += view.text.length;
      if (chars > cap) { over = true; throw new Error("test-work-cap"); }
      return view;
    };
    View.join = (views) => track(origJoin.call(View, views));
    View.stub = (text, at) => track(origStub.call(View, text, at));
    View.prototype.slice = function (this: View, start: number, end?: number) { return track(origSlice.call(this, start, end)); };
    try { run(); } catch (err) { if (!over) throw err; } finally { View.join = origJoin; View.stub = origStub; View.prototype.slice = origSlice; }
    return { chars, over };
  };
  const [smallRows, bigRows] = [each(work.at(work.sizes[0])), each(work.at(work.sizes[1]))];
  return smallRows.every((row, i) => {
    const [s, l] = [measure(row), measure(bigRows[i])];
    return !s.over && !l.over && s.chars > 0 && l.chars <= 6 * s.chars;
  });
}

/** Scrub-time ratio between decreasing batches and one-per-scrub (L2665). */
function batchRatio(options: ApiFnOptions, work: Work): boolean {
  const names = options.redactHeaders ?? [];
  const buildReg = (seq: Sequence): { registry: CredentialRegistry; text: string } => {
    const registry = createCredentialRegistry(names);
    scrubSequence(registry, { ...seq, texts: [] });
    return { registry, text: seq.texts[0] };
  };
  const dec = buildReg(work.at(work.sizes[0]) as Sequence);
  const ref = buildReg(work.reference!() as Sequence);
  const best = ({ registry, text }: { registry: CredentialRegistry; text: string }): number => {
    let min = Number.POSITIVE_INFINITY;
    for (let r = 0; r < 3; r += 1) {
      const start = performance.now();
      for (let i = 0; i < 20; i += 1) registry.scrub(text);
      min = Math.min(min, performance.now() - start);
    }
    return min;
  };
  best(dec);
  best(ref);
  return [0, 1, 2, 3, 4].some(() => best(dec) / Math.max(best(ref), 0.5) < 4);
}

/**
 * The source's work checks: timing (8x takes under 24x), URL-parse characters, View characters, or batch ratio.
 */
function linear(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  if (work.mode === "url-chars") return urlChars(testCase, options, work);
  if (work.mode === "view-chars") return viewChars(testCase, options, work);
  if (work.mode === "batch-ratio") return batchRatio(options, work);
  const { sizes: [small, big], at, only, minBaseMs = 0.05 } = work;
  const elapsed = (input: unknown): number => {
    const run = operation(testCase, input, options, only);
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  const larger = each(at(big));
  const scales = (row: unknown, bigger: unknown): boolean => {
    elapsed(row); // warm-up
    const base = Math.max(minBaseMs, Math.min(elapsed(row), elapsed(row), elapsed(row)));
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
