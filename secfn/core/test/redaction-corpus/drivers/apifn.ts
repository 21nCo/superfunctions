import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import { runCollection } from "../../../../../apifn/collections/src/runner/runner.js";
import type { Collection, HttpClientResponse } from "../../../../../apifn/collections/src/types.js";
import { listLength, READ_CAP } from "../../../../../apifn/core/src/header-map.js";
import { formDecode, percentDecode } from "../../../../../apifn/core/src/redact-keys.js";
import { isFormBody } from "../../../../../apifn/core/src/redact-syntax.js";
import { View } from "../../../../../apifn/core/src/redact-text.js";
import {
  REDACTED, WITHHELD, contextOf, createCredentialRegistry, danglingPrefix, finalUrl, headerValue, redactBody, redactBodyIn, redactHeaderMap, redactHeaders, redactJsonValue, redactText, redactTextIn, redactUrl, readHeaderMap, urlIn, walkJson,
  type Context, type CredentialRegistry,
} from "../../../../../apifn/core/src/redact.js";
import { postChecks, workInputs, type Work } from "../cases/apifn-families.js";
import { flatten, resolveSpan, type Driver, type DriverRun } from "../evaluate.js";
import { isBuilder, type RedactionCase } from "../schema.js";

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
  /** Per-row Content-Type values for batched body cases. */
  contentTypes?: Array<string | undefined>;
  /** Report whether a second pass over the output changes nothing (`details.stable`); boolean[] selects per row, `"uncapped"` checks non-structural uncapped rows. */
  stable?: boolean | boolean[] | "uncapped";
  /** Report whether the output equals the input exactly (`details.unchanged`). */
  unchanged?: boolean;
  /** `false` skips the marker provenance check (`details.provenance`). */
  provenance?: boolean;
  /** What each output is, in input order (`details.expected`); a header map is compared as its JSON. */
  expected?: string[];
  /** Frozen split-reference expectation, recorded separately from `expected` (`details.frozenExpected`). */
  frozenExpected?: string[];
  /** Text each output holds, in input order (`details.keeps`). */
  keeps?: Array<string | string[]>;
  /** `keeps` reads the output percent-decoded up to three times (with `+` as space), or once strictly (`decodeURIComponent`) when `"strict-once"`. */
  decodedKeeps?: boolean | "strict-once";
  /** Text no output holds in any letter case (`details.absent`). */
  absent?: string[];
  /** Report whether each string output, or emitted body, parses as JSON (`details.parses`). */
  parses?: boolean;
  /** Top-level own properties each parsed JSON output object must hold with deep-strict equality (`details.jsonFields`). */
  jsonFields?: Record<string, unknown>;
  /** `absent` reads the output percent-decoded, markers removed; `"strict-safe"` decodes once escaping lone `%`; `"strict-then-safe"` decodes once strictly then once escaping lone `%`. */
  decoded?: boolean | "strict-safe" | "strict-then-safe";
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
  /** A body collected into a fresh registry before a direct replay. */
  collectBefore?: { method: "collectRequest" | "collectResponse"; body: string; contentType: string };
  /** Report whether each output holds this text as often as its input (`details.sameCount`). */
  sameCount?: string;
  /** Frozen report boundary's UTF-8 byte cap on a redacted response body. */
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
  /** Per-row parsed target URL and relative-reference invariants (`details.targetCheck`). */
  targetCheck?: TargetCheckSpec[];
  /** Check that non-structural rows preserve a safe suffix (`details.suffixCheck`). */
  suffixCheck?: { suffix: string; present: boolean[] };
  /** Check report output shape at actual paths (`details.reportShape`); array checks per row. */
  reportShape?: ReportShapeSpec | ReportShapeSpec[];
  /** Check LogFn reporter lifecycle outcome per row (`details.lifecycleCheck`). */
  lifecycleCheck?: LifecycleCheckSpec[];
  /** Carry withheld `error` / `expected` fields on attempt/assertion records and preserve empty capped slots as `undefined`, as frozen `report-redaction.ts` emits them. */
  withholdListFields?: boolean;
  /** Run a direct entry through its internal emitter (`redactBodyIn`, `urlIn`, etc.) instead of the public wrapper. */
  internalEmitter?: boolean;
  /** Treat `apifn.redactJsonValue` array input as a batch of separate values instead of one root array. */
  batchJson?: boolean;
  /** Run `walkJson` with a recording capture and check `unparsed`, `unparsedCount`, `found`, `foundCalls`, `notFoundCalls`, and optional `throws` (`details.walkCapture`). */
  walkCapture?: {
    unparsed?: boolean;
    unparsedCount?: number;
    found?: string[];
    foundCalls?: Array<[string | undefined, unknown[], string | undefined]>;
    notFoundCalls?: Array<[string | undefined, unknown[], string | undefined]>;
    throws?: string;
  };
  /** Run `redactBodyIn` with a recording capture and check `unparsed` and `found` uniformly or per row (`details.bodyCapture`). */
  bodyCapture?: { unparsed?: boolean; found?: string[] } | Array<{ unparsed?: boolean; found?: string[] }>;
  /** Supply a fresh registry to a direct entry and verify none of these probe strings are registered in it (`details.registryUnmutated`). */
  registryUnmutated?: string[];
  /** Check `readHeaderMap` (and optionally `redactHeaderMap` capture `unparsed`) per row (`details.headerMapCheck`). */
  headerMapCheck?: Array<{
    complete: boolean;
    headers?: Array<[string, string]>;
    sortedHeaders?: Array<[string, string]>;
    containsHeaders?: Array<[string, string]>;
    absent?: string[];
    unparsed?: boolean;
  }>;
  /** Check `isFormBody(body, contentType)` per row (`details.formClass`). */
  formClass?: Array<boolean | "both" | undefined>;
}

interface TargetCheckSpec {
  ref: string;
  hop: string;
  relative?: boolean;
  mustStayRelative?: boolean;
  safeParam?: [string, string];
  maskedSegment?: string;
  allowHostDrop?: boolean;
  /** Exact substrings that must not appear in the selected output field. */
  absent?: string[];
}

interface ReportShapeSpec {
  resultsLength?: number;
  resultStatuses?: string[];
  fields?: Record<string, unknown>;
  summaryEquals?: unknown;
  durationEquals?: number;
  undefinedPaths?: string[];
  /** Array paths whose elements from the given index onward must all be `undefined`. */
  undefinedTailFrom?: Record<string, number>;
}

interface LifecycleEventExpectation {
  level: string;
  event: string;
  message?: string;
  payloadMatch?: Record<string, unknown>;
  payloadEquals?: Record<string, unknown>;
}

interface LifecycleCheckSpec {
  threw?: boolean;
  errorCalls?: number;
  warnCalls?: number;
  infoCalls?: number;
  debugCalls?: number;
  errorEvents?: string[];
  hasEvent?: LifecycleEventExpectation[];
}

export interface SourceCheckInput {
  file: string;
  check: "no-compensator" | "no-reader-scrub";
  sourceOverride?: string;
}

type LogFnEvent =
  | { op: "start"; redactHeaders?: string[]; named?: Array<Record<string, unknown>>; collection?: string; environment?: string }
  | { op: "requestStart"; item: { name?: string; path?: string; request?: { url?: string; headers?: unknown } } }
  | { op: "requestComplete"; result: Exchange }
  | { op: "complete"; results?: Exchange[]; reportMeta?: ReportMeta; sinkThrows?: boolean };

interface ReportMeta {
  collection?: string;
  environment?: string;
  itemName?: string;
  itemPath?: string;
  name?: string;
  path?: string;
  error?: string;
  duration?: unknown;
  summary?: unknown;
  metadata?: unknown;
  results?: unknown;
  extra?: unknown[];
}

/** One exchange to collect into a registry and then emit, with text that echoes its values later. */
interface Exchange {
  url?: string;
  name?: string;
  path?: string;
  method?: unknown;
  status?: unknown;
  duration?: unknown;
  error?: string;
  warnings?: unknown;
  attempts?: unknown;
  assertions?: unknown;
  request?: { url?: string; headers?: unknown; body?: unknown; details?: unknown };
  response?: { url?: string; headers?: unknown; body?: unknown; size?: number; incomplete?: boolean; redirects?: unknown; details?: unknown };
  /** A body emitted with the registry and never collected. */
  emit?: string;
  /** A parsed value emitted through `walkJson` after collection (e.g. a fresh copy after a getter throw). */
  emitValue?: unknown;
  /** Emit the collected body alone, rebuilding it only if collection failed. */
  jsonBodyReplay?: { side: "request" | "response"; build: () => unknown };
  /** Direct-member exchanges on the same side, each collected into a registry of its own, for `details.parity`. */
  controls?: Exchange[];
  /** Diagnostic values, collected and emitted as response data. */
  diagnostics?: unknown[];
  /** Named values (environment variables, overrides) collected via `registry.collectNamed`. */
  named?: Array<Record<string, unknown>>;
  /** Report-level metadata fields and extra nodes. */
  reportMeta?: ReportMeta;
  /** Additional exchanges sharing the same report registry (may be an array with unreadable slots). */
  results?: unknown;
  /** Stateful event sequence for the LogFn reporter lifecycle model. */
  events?: LogFnEvent[];
  /** After collecting the exchange, emit `registry.scrub(redactUrl(ref, { base, registry }))` at `scrubbedUrl`. */
  scrubUrl?: { ref: string; base: string };
  /** A sibling result's error in the same report. */
  siblingError?: string;
  echo?: string;
  /** A second echo text scrubbed against the same registry (e.g. block 138's separate phrase check). */
  secondEcho?: string;
  /** Runtime builder called with the live registry (re-entrant getters, large cap arrays). */
  prepare?: (registry: CredentialRegistry) => Partial<Exchange>;
  /** Post-collection (or post-emission in report mode) assertion hook (read counts, re-entry throw check). */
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

/** Caps redacted output and trims dangling prefixes after upstream clipping or the report's own cut. */
function trimClipped(text: string, limit: number, upstreamClipped: boolean, registry: CredentialRegistry): string {
  const bytes = Buffer.byteLength(text, "utf8");
  const exceedsLimit = Number.isFinite(limit) && bytes > limit;
  if (!upstreamClipped && !exceedsLimit) return text;
  let cut = text;
  if (exceedsLimit) {
    let end = 0;
    let remaining = limit;
    for (const char of text) {
      remaining -= Buffer.byteLength(char, "utf8");
      if (remaining < 0) break;
      end += char.length;
    }
    cut = text.slice(0, end);
  }
  return cut.slice(0, cut.length - danglingPrefix(registry, cut));
}

const COUNT_KEYS = new Set(["total", "passed", "failed", "skipped", "errors", "duration"]);
const METHOD_RE = /^[A-Za-z]{1,16}$/;
const VALID_STATUSES = new Set(["passed", "failed", "skipped", "error"]);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== "object") return false;
  try { return !Array.isArray(value); } catch { return false; }
};

/**
 * Snapshots a node once (respecting the budget cap and preserving own `__proto__` members) so report-mode collection
 * and emission share one read of every getter and stop before past-cap entries.
 */
function safeSnapshot(node: unknown, onFault: () => void, budget: { left: number }, copies: Map<object, unknown>, boundedList = false): unknown {
  if (node === null || node === undefined || typeof node !== "object") {
    return typeof node === "function" || typeof node === "symbol" ? undefined : node;
  }
  if (copies.has(node)) return copies.get(node);
  if (budget.left <= 0) { onFault(); return undefined; }
  let isArr: boolean;
  try {
    isArr = Array.isArray(node);
  } catch {
    onFault();
    return undefined;
  }
  if (isArr) {
    const len = listLength(node);
    const overBudget = len.count > budget.left;
    if (!len.complete || overBudget) {
      onFault();
      if (!boundedList) return undefined;
    }
    // The outer report list uses the reader's own slot cap. The budget still applies to copied members.
    if (!boundedList) budget.left -= len.count;
    const copy: unknown[] = new Array(len.count);
    copies.set(node, copy);
    for (let i = 0; i < len.count; i += 1) {
      let item: unknown;
      try {
        item = (node as Record<number, unknown>)[i];
      } catch {
        onFault();
        if (!boundedList) copy[i] = undefined;
        continue;
      }
      if (item !== undefined || !boundedList) copy[i] = safeSnapshot(item, onFault, budget, copies);
    }
    return copy;
  }
  let keys: Array<string | symbol>;
  try {
    keys = Reflect.ownKeys(node);
  } catch {
    onFault();
    return undefined;
  }
  if (keys.length > budget.left) { onFault(); return undefined; }
  budget.left -= keys.length;
  const copy: Record<string, unknown> = {};
  copies.set(node, copy);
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
    const snap = safeSnapshot(value, onFault, budget, copies);
    Object.defineProperty(copy, key, { value: snap, enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

const REPORT_RESULT_LISTS = ["warnings", "attempts", "assertions"] as const;

interface ExchangeSnapshots {
  prepared?: Exchange;
  resolvedRequestUrl?: string;
  boundedRedirects?: unknown[];
  requestDetails?: unknown;
  hasRequestDetails?: boolean;
  responseDetails?: unknown;
  hasResponseDetails?: boolean;
  diagnostics?: unknown[];
  resultLists?: Partial<Record<(typeof REPORT_RESULT_LISTS)[number], unknown>>;
  summary?: unknown;
  hasSummary?: boolean;
  metadata?: unknown;
  hasMetadata?: boolean;
  duration?: unknown;
  hasDuration?: boolean;
  resultProto?: unknown;
  requestProto?: unknown;
}

const hasOwnData = (obj: object, prop: string): boolean => {
  try {
    const d = Reflect.getOwnPropertyDescriptor(obj, prop);
    return d !== undefined && "value" in d;
  } catch { return false; }
};

const ownPropDesc = (obj: object, prop: PropertyKey, onFault: () => void): PropertyDescriptor | undefined => {
  try { return Reflect.getOwnPropertyDescriptor(obj, prop); } catch { onFault(); return undefined; }
};

/** Collects one exchange into `registry`, returning whether all reads completed cleanly. */
function collectExchange(
  rawExchange: Exchange, registry: CredentialRegistry, budget: { left: number }, report = false, snapshots?: ExchangeSnapshots,
): boolean {
  const exchange = rawExchange.prepare ? { ...rawExchange, ...rawExchange.prepare(registry) } : rawExchange;
  if (snapshots && exchange !== rawExchange) snapshots.prepared = exchange;
  const { url, request, response, diagnostics = [], named = [], reportMeta, siblingError, name: resName, path: resPath, error: resError } = exchange;
  let complete = true;
  const fault = () => { complete = false; };
  const attempt = (work: () => void): void => {
    try {
      work();
    } catch {
      complete = false;
    }
  };
  const copies = new Map<object, unknown>();
  const collectSnap = (snap: unknown): void => {
    if (snap === undefined) return;
    attempt(() => registry.collectResponse({ body: [snap] }));
  };
  const snapshotProto = (node: object): unknown => {
    const desc = ownPropDesc(node, "__proto__", fault);
    if (!desc?.enumerable) return undefined;
    let snap: unknown;
    attempt(() => { snap = safeSnapshot("value" in desc ? desc.value : desc.get?.call(node), fault, budget, copies); });
    collectSnap(snap);
    return snap;
  };
  if (report && snapshots) snapshots.resultProto = snapshotProto(exchange);
  for (const bag of named) attempt(() => registry.collectNamed(bag));
  if (url !== undefined) attempt(() => registry.collectRequest({ url }));
  let capturedRequestUrl: string | undefined;
  if (request) {
    if (report && snapshots) snapshots.requestProto = snapshotProto(request);
    const urlDesc = ownPropDesc(request, "url", fault);
    if (urlDesc && "value" in urlDesc) {
      if (typeof urlDesc.value === "string") capturedRequestUrl = urlDesc.value;
      attempt(() => registry.collectRequest(urlDesc.value === undefined && url !== undefined ? { ...request, url } : request));
    } else if (urlDesc && ("get" in urlDesc || "set" in urlDesc)) {
      // Memoize the request `url` accessor inside `collectRequest` so re-entry runs at the same point and the getter runs once.
      let read = false;
      let val: unknown;
      let threwErr: unknown;
      let hasErr = false;
      const wrapped = Object.create(Object.getPrototypeOf(request) as object) as Record<string, unknown>;
      for (const key of Reflect.ownKeys(request)) {
        if (key === "url") continue;
        const d = ownPropDesc(request, String(key), fault);
        if (d) Object.defineProperty(wrapped, key, d);
      }
      Object.defineProperty(wrapped, "url", {
        enumerable: urlDesc.enumerable ?? true,
        configurable: true,
        get() {
          if (!read) {
            read = true;
            try {
              val = urlDesc.get?.call(request);
              if (typeof val === "string") capturedRequestUrl = val;
            } catch (err) {
              hasErr = true;
              threwErr = err;
              throw err;
            }
          }
          if (hasErr) throw threwErr;
          return val;
        },
      });
      attempt(() => registry.collectRequest(wrapped));
    } else {
      attempt(() => registry.collectRequest(url !== undefined ? { ...request, url } : request));
    }
    const reqDetailsDesc = ownPropDesc(request, "details", fault);
    if (reqDetailsDesc && "value" in reqDetailsDesc && reqDetailsDesc.value !== undefined) {
      if (report) {
        const snap = safeSnapshot(reqDetailsDesc.value, fault, budget, copies);
        if (snapshots) { snapshots.requestDetails = snap; snapshots.hasRequestDetails = true; }
        collectSnap(snap);
      } else {
        safeCollectNode(reqDetailsDesc.value, registry, fault, budget);
      }
    }
  }
  const requestUrl = capturedRequestUrl ?? url;
  if (snapshots) snapshots.resolvedRequestUrl = requestUrl;
  if (response) {
    if (hasOwnData(response, "incomplete") && response.incomplete) fault();
    const resUrlDesc = ownPropDesc(response, "url", fault);
    const responseNeedsBase = resUrlDesc === undefined || ("value" in resUrlDesc && (resUrlDesc.value === undefined || resUrlDesc.value === null));
    const withBase = () => {
      if (requestUrl === undefined || !responseNeedsBase) return response;
      const members: [PropertyKey, unknown][] = [];
      for (const key of Reflect.ownKeys(response)) {
        if (!ownPropDesc(response, key, fault)?.enumerable) continue;
        attempt(() => { members.push([key, Reflect.get(response, key)]); });
      }
      return { ...Object.fromEntries(members), url: requestUrl };
    };
    // Validate redirects list length safely when redirects is a plain data property; getters run inside `collectResponse`.
    const redirectsDesc = ownPropDesc(response, "redirects", fault);
    const redirectsVal = redirectsDesc && "value" in redirectsDesc ? redirectsDesc.value : undefined;
    if (redirectsVal !== undefined && redirectsVal !== null && typeof redirectsVal === "object") {
      const len = listLength(redirectsVal);
      if (!len.complete || len.count > 100_000) {
        fault();
        attempt(() => registry.collectResponse({ ...withBase(), redirects: undefined }));
        if (report && Array.isArray(redirectsVal)) {
          const hops = new Array<unknown>(len.count);
          for (let i = 0; i < hops.length; i += 1) {
            try {
              const hop = redirectsVal[i];
              if (hop === undefined) continue;
              hops[i] = safeSnapshot(hop, fault, budget, copies);
              if (hops[i] !== undefined) attempt(() => registry.collectResponse({ redirects: [hops[i]] }));
            } catch {
              fault();
            }
          }
          if (snapshots) snapshots.boundedRedirects = hops;
        }
      } else {
        const before = complete;
        attempt(() => registry.collectResponse(withBase()));
        // Only the report-boundary sanitizer walks redirect slots individually after a failing collectResponse;
        // redact-families cases must record strictly what one collectResponse call captures.
        if (report && !complete && before && Array.isArray(redirectsVal)) {
          for (const hop of safeList(redirectsVal, 100_000, fault)) {
            if (hop && typeof hop === "object") attempt(() => registry.collectResponse({ redirects: [hop] }));
          }
        }
      }
    } else {
      attempt(() => registry.collectResponse(withBase()));
    }
    const resDetailsDesc = ownPropDesc(response, "details", fault);
    if (resDetailsDesc && "value" in resDetailsDesc && resDetailsDesc.value !== undefined) {
      if (report) {
        const snap = safeSnapshot(resDetailsDesc.value, fault, budget, copies);
        if (snapshots) { snapshots.responseDetails = snap; snapshots.hasResponseDetails = true; }
        collectSnap(snap);
      } else {
        safeCollectNode(resDetailsDesc.value, registry, fault, budget);
      }
    }
  }
  if (report) {
    const diagSnaps: unknown[] = [];
    for (const item of diagnostics) {
      const snap = safeSnapshot(item, fault, budget, copies);
      diagSnaps.push(snap);
      collectSnap(snap);
    }
    if (snapshots) snapshots.diagnostics = diagSnaps;
  } else {
    for (const item of diagnostics) {
      try {
        if (item && typeof item === "object" && Array.isArray(item)) {
          const len = listLength(item);
          if (!len.complete || len.count > 100_000) { fault(); continue; }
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
  }
  if (report) {
    for (const field of REPORT_RESULT_LISTS) {
      const value = exchange[field];
      if (value === undefined) continue;
      const snap = safeSnapshot(value, fault, budget, copies, true);
      if (snapshots) (snapshots.resultLists ??= {})[field] = snap;
      if (Array.isArray(snap) && snap.length > 100_000) snap.forEach(collectSnap);
      else collectSnap(snap);
    }
  } else {
    collectSnap(exchange.assertions);
  }
  if (resName !== undefined) attempt(() => registry.collectResponse({ body: [resName] }));
  if (resPath !== undefined) attempt(() => registry.collectResponse({ body: [resPath] }));
  if (resError !== undefined) attempt(() => registry.collectResponse({ body: [resError] }));
  if (reportMeta) {
    // Snapshot duration and summary first so numeric counts are captured before large sibling members exhaust the budget.
    if (Reflect.has(reportMeta, "duration")) {
      let dur: unknown;
      try { dur = reportMeta.duration; } catch { fault(); }
      if (snapshots) { snapshots.duration = dur; snapshots.hasDuration = true; }
      if (typeof dur === "string") attempt(() => registry.collectResponse({ body: [dur] }));
    }
    if (Reflect.has(reportMeta, "summary")) {
      let rawSummary: unknown;
      let ok = true;
      try { rawSummary = reportMeta.summary; } catch { fault(); ok = false; }
      if (snapshots) snapshots.hasSummary = true;
      if (ok && rawSummary !== undefined) {
        if (report) {
          const snap = safeSnapshot(rawSummary, fault, budget, copies);
          if (snapshots) snapshots.summary = snap;
          collectSnap(snap);
        } else {
          safeCollectNode(rawSummary, registry, fault, budget);
        }
      }
    }
    if (Reflect.has(reportMeta, "metadata")) {
      let rawMeta: unknown;
      let ok = true;
      try { rawMeta = reportMeta.metadata; } catch { fault(); ok = false; }
      if (snapshots) snapshots.hasMetadata = true;
      if (ok && rawMeta !== undefined) {
        if (report) {
          const snap = safeSnapshot(rawMeta, fault, budget, copies);
          if (snapshots) snapshots.metadata = snap;
          collectSnap(snap);
        } else {
          safeCollectNode(rawMeta, registry, fault, budget);
        }
      }
    }
    for (const extra of reportMeta.extra ?? []) {
      if (report) collectSnap(safeSnapshot(extra, fault, budget, copies));
      else safeCollectNode(extra, registry, fault, budget);
    }
  }
  if (siblingError !== undefined) attempt(() => registry.collectResponse({ body: [siblingError] }));
  return complete;
}

function numericCounts(entry: unknown): Record<string, number> {
  if (!isPlainRecord(entry)) return {};
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(entry)) {
    if (COUNT_KEYS.has(key) && typeof val === "number") out[key] = val;
  }
  return out;
}

function emitSummary(snap: unknown, hasSummary: boolean, ctx: Context, withheld: boolean): unknown {
  if (!hasSummary) return undefined;
  if (isPlainRecord(snap)) {
    const kept = numericCounts(snap);
    if (withheld) return kept;
    const extra = Object.fromEntries(Object.entries(snap).filter(([key]) => !Object.hasOwn(kept, key)));
    const sanitized = walkJson(extra, ctx);
    return { ...(isPlainRecord(sanitized) ? sanitized : {}), ...kept };
  }
  return withheld ? WITHHELD : walkJson(snap, ctx);
}

/**
 * Stateful LogFn reporter lifecycle model (restating the split-reference `logfnReporter` run-lifecycle rules while
 * delegating all credential collection and redaction to dev's `createCredentialRegistry`, `collectNamed`,
 * `redactTextIn`, `urlIn` and `walkJson`).
 */
function runLogfnLifecycle(
  events: readonly LogFnEvent[], names: readonly string[], report: boolean,
  options: Pick<ApiFnOptions, "bodyLimit" | "provenanceIncomplete">,
): Record<string, unknown> {
  let openRuns = 0;
  let activeNames: string[] = [...names];
  let activeRegistry = createCredentialRegistry(activeNames);
  let openHistory: Array<{ named?: Array<Record<string, unknown>>; exchanges: Exchange[] }> = [];
  let buffered: Exchange[] = [];
  let runComplete = true;
  let allComplete = true;
  let errorCalls = 0;
  let warnCalls = 0;
  let infoCalls = 0;
  let debugCalls = 0;
  let threw = false;
  const emitted: Array<{ level: string; event: string; message?: string; payload: Record<string, unknown> }> = [];

  const recollectHistory = (): void => {
    const budget = { left: 100_000 };
    for (const entry of openHistory) {
      for (const bag of entry.named ?? []) {
        try { activeRegistry.collectNamed(bag); } catch { runComplete = false; }
      }
      for (const ex of entry.exchanges) {
        if (!collectExchange(ex, activeRegistry, budget, report)) runComplete = false;
      }
    }
  };

  for (const ev of events) {
    if (ev.op === "start") {
      buffered = [];
      openRuns += 1;
      const runNames = ev.redactHeaders ?? [];
      const widened = runNames.some((n) => !activeNames.includes(n));
      if (widened) {
        activeNames = [...new Set([...activeNames, ...runNames])];
        activeRegistry = createCredentialRegistry(activeNames);
        recollectHistory();
      }
      for (const bag of ev.named ?? []) {
        try { activeRegistry.collectNamed(bag); } catch { runComplete = false; }
      }
      openHistory.push({ named: ev.named, exchanges: [] });
      const ctx = contextOf({ registry: activeRegistry, redactHeaders: activeNames });
      if (ev.collection !== undefined || ev.environment !== undefined) {
        infoCalls += 1;
        emitted.push({
          level: "info",
          event: "collection_run_start",
          payload: {
            collection: ev.collection === undefined ? undefined : redactTextIn(ev.collection, ctx),
            environment: ev.environment === undefined ? undefined : redactTextIn(ev.environment, ctx),
          },
        });
      }
      continue;
    }
    if (ev.op === "requestStart") {
      const budget = { left: 100_000 };
      if (ev.item.request) {
        const reqEx: Exchange = { request: ev.item.request };
        if (!collectExchange(reqEx, activeRegistry, budget, report)) runComplete = false;
        if (openHistory.length > 0) openHistory[openHistory.length - 1]!.exchanges.push(reqEx);
      }
      const ctx = contextOf({ registry: activeRegistry, redactHeaders: activeNames });
      debugCalls += 1;
      emitted.push({
        level: "debug",
        event: "collection_request_start",
        payload: {
          name: ev.item.name === undefined ? undefined : redactTextIn(ev.item.name, ctx),
          path: ev.item.path === undefined ? undefined : redactTextIn(ev.item.path, ctx),
        },
      });
      continue;
    }
    if (ev.op === "requestComplete") {
      const budget = { left: 100_000 };
      if (!collectExchange(ev.result, activeRegistry, budget, report)) runComplete = false;
      if (openHistory.length > 0) openHistory[openHistory.length - 1]!.exchanges.push(ev.result);
      buffered.push(ev.result);
      // Only validated outcome tokens (HTTP method, known status, finite duration) are streamed before onComplete.
      const method = typeof ev.result.method === "string" && METHOD_RE.test(ev.result.method) ? ev.result.method : WITHHELD;
      const status = typeof ev.result.status === "string" && VALID_STATUSES.has(ev.result.status) ? ev.result.status : WITHHELD;
      const duration = typeof ev.result.duration === "number" && Number.isFinite(ev.result.duration) ? ev.result.duration : WITHHELD;
      if (status === "failed" || status === "error") {
        warnCalls += 1;
        emitted.push({ level: "warn", event: "collection_request_complete", payload: { method, duration_ms: duration, status } });
      } else {
        infoCalls += 1;
        emitted.push({ level: "info", event: "collection_request_complete", payload: { method, duration_ms: duration, status } });
      }
      continue;
    }
    // `complete`: snapshot and release buffered raw results before attempting emission, so a sink throw never replays them.
    const streamed = buffered;
    buffered = [];
    const budget = { left: 100_000 };
    const metaSnaps: ExchangeSnapshots = {};
    const resSnaps: ExchangeSnapshots[] = [];
    let targetResults = ev.results ?? (openRuns <= 1 ? streamed : []);
    if (ev.results === undefined && ev.reportMeta) {
      try {
        const results = ev.reportMeta.results;
        if (Array.isArray(results)) {
          let readable = true;
          const items = safeList(results, READ_CAP, () => { readable = false; });
          if (readable && items.every((item) => item !== null && typeof item === "object")) {
            targetResults = items as Exchange[];
          } else {
            runComplete = false;
          }
        }
      } catch {
        runComplete = false;
      }
    }
    for (const ex of targetResults) {
      const snap: ExchangeSnapshots = {};
      if (!collectExchange(ex, activeRegistry, budget, report, snap)) runComplete = false;
      resSnaps.push(snap);
    }
    if (ev.reportMeta) {
      if (!collectExchange({ reportMeta: ev.reportMeta }, activeRegistry, budget, true, metaSnaps)) runComplete = false;
    }
    const withheld = report && (!runComplete || options.provenanceIncomplete === true);
    const ctx = contextOf({ registry: activeRegistry, redactHeaders: activeNames });
    try {
      for (let i = 0; i < targetResults.length; i += 1) {
        const res = targetResults[i]!;
        const emittedRes = emitExchange(res, activeRegistry, ctx, withheld, options.bodyLimit, resSnaps[i]);
        const rawName = res.name ?? res.reportMeta?.name;
        const rawErr = res.error ?? res.reportMeta?.error;
        const reqName = rawName === undefined ? undefined : withheld ? WITHHELD : redactTextIn(rawName, ctx);
        const errMsg = rawErr === undefined ? undefined : withheld ? WITHHELD : redactTextIn(rawErr, ctx);
        const resUrl = emittedRes.url ?? (emittedRes.request as { url?: unknown } | undefined)?.url;
        const safeMethod = typeof res.method === "string" && METHOD_RE.test(res.method)
          ? res.method
          : res.method === undefined ? undefined : withheld ? WITHHELD : redactTextIn(String(res.method), ctx);
        const safeStatus = typeof res.status === "string" && VALID_STATUSES.has(res.status)
          ? res.status
          : res.status === undefined ? undefined : withheld ? WITHHELD : redactTextIn(String(res.status), ctx);
        const isDiag = res.status === "error" || res.status === "failed" || rawErr !== undefined;
        if (isDiag) {
          errorCalls += 1;
          if (ev.sinkThrows) throw new Error("logfn unavailable");
          const failedAssertions = Array.isArray(res.assertions)
            ? (withheld ? WITHHELD : walkJson(res.assertions.filter((a) => !(a as { passed?: boolean })?.passed), ctx))
            : undefined;
          emitted.push({
            level: "error",
            event: "collection_request_diagnostics",
            message: errMsg ?? "Request failed assertions",
            payload: {
              request_name: reqName,
              method: safeMethod,
              url: resUrl,
              status: safeStatus,
              ...(failedAssertions === undefined ? {} : { failed_assertions: failedAssertions }),
            },
          });
        } else {
          infoCalls += 1;
          emitted.push({
            level: "info",
            event: "collection_request_result",
            payload: {
              request_name: reqName,
              method: safeMethod,
              url: resUrl,
              status: safeStatus,
            },
          });
        }
      }
      if (ev.reportMeta) {
        infoCalls += 1;
        const summaryOut = emitSummary(metaSnaps.summary, metaSnaps.hasSummary === true, ctx, withheld);
        const durationOut = typeof metaSnaps.duration === "number" ? metaSnaps.duration : undefined;
        emitted.push({
          level: "info",
          event: "collection_run_complete",
          payload: {
            ...(durationOut === undefined ? {} : { duration_ms: durationOut }),
            ...(summaryOut === undefined ? {} : { summary: summaryOut }),
            collection: ev.reportMeta.collection === undefined || withheld ? undefined : redactTextIn(ev.reportMeta.collection, ctx),
            environment: ev.reportMeta.environment === undefined || withheld ? undefined : redactTextIn(ev.reportMeta.environment, ctx),
          },
        });
      }
    } catch {
      threw = true;
    } finally {
      if (!runComplete) allComplete = false;
      openRuns = Math.max(0, openRuns - 1);
      if (openRuns === 0) {
        activeNames = [...names];
        activeRegistry = createCredentialRegistry(activeNames);
        openHistory = [];
        runComplete = true;
      }
    }
  }
  return { complete: allComplete, errorCalls, warnCalls, infoCalls, debugCalls, threw, events: emitted };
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
  options: Pick<ApiFnOptions, "bodyLimit" | "provenanceIncomplete" | "withholdListFields"> = {},
): Record<string, unknown> {
  if (exchange.events) {
    return runLogfnLifecycle(exchange.events, names, report, options);
  }

  const budget = { left: 100_000 };
  const mainSnapshots: ExchangeSnapshots = {};
  let complete = collectExchange(exchange, registry, budget, report, mainSnapshots);
  // Drive collection and emission from the same `exchange.results` list, preserving slot count on unreadable slots.
  type ResultSlot = { exchange: Exchange; snapshots: ExchangeSnapshots };
  let resultSlots: Array<ResultSlot | undefined> | undefined;
  if (exchange.results !== undefined) {
    resultSlots = [];
    if (exchange.results === null || typeof exchange.results !== "object") {
      complete = false;
    } else {
      let isArr = false;
      try { isArr = Array.isArray(exchange.results); } catch { complete = false; }
      const len = isArr ? listLength(exchange.results) : { count: 0, complete: false };
      if (!len.complete || (!report && len.count > 100_000)) complete = false;
      if (report || (len.complete && len.count <= 100_000)) {
        for (let i = 0; i < len.count; i += 1) {
          let item: unknown;
          try {
            item = (exchange.results as Record<number, unknown>)[i];
          } catch {
            complete = false;
            resultSlots.push(undefined);
            continue;
          }
          if (item && typeof item === "object") {
            let readableObj = true;
            try { Reflect.ownKeys(item); } catch { readableObj = false; }
            if (!readableObj) {
              complete = false;
              resultSlots.push(undefined);
              continue;
            }
            const slotSnaps: ExchangeSnapshots = {};
            if (!collectExchange(item as Exchange, registry, budget, report, slotSnaps)) complete = false;
            resultSlots.push({ exchange: item as Exchange, snapshots: slotSnaps });
          } else {
            complete = false;
            resultSlots.push(undefined);
          }
        }
      }
    }
  }
  // In non-report mode, verify checks collector read counts before walkJson emission (matching source blocks 2981/2985).
  let verified = !report && exchange.verify ? exchange.verify() : true;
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
    !complete || options.provenanceIncomplete === true || hasIncompleteSide(mainSnapshots.prepared ?? exchange)
    || (resultSlots ?? []).some((slot) => slot !== undefined && hasIncompleteSide(slot.snapshots.prepared ?? slot.exchange))
  );
  const ctx = contextOf({ registry, redactHeaders: names });
  if (exchange.jsonBodyReplay) {
    const { side, build } = exchange.jsonBodyReplay;
    const selected = complete ? exchange[side]?.body : build();
    const echo = complete && exchange.echo !== undefined ? registry.scrub(exchange.echo) : undefined;
    return { complete, verified, emitted: walkJson(selected, ctx), echo };
  }
  const base = emitExchange(exchange, registry, ctx, withheld, options.bodyLimit, mainSnapshots, options.withholdListFields);
  if (resultSlots !== undefined) {
    const unreadable = { withheld: WITHHELD };
    base.results = resultSlots.map((slot) => slot
      ? emitExchange(slot.exchange, registry, ctx, withheld, options.bodyLimit, slot.snapshots, options.withholdListFields)
      : unreadable);
  }
  // In report mode, verify runs after full report emission (matching frozen block 552 and 873).
  if (report && exchange.verify) verified = exchange.verify();
  return { complete, verified, ...base };
}

function emitExchange(
  rawExchange: Exchange, registry: CredentialRegistry, ctx: Context, withheld: boolean, bodyLimit: number | undefined,
  snapshots?: ExchangeSnapshots, withholdListFields = false,
): Record<string, unknown> {
  const exchange = snapshots?.prepared ?? rawExchange;
  const { url, request, response, diagnostics = [], reportMeta, siblingError, echo, secondEcho } = exchange;
  // A collector-only echo must reflect the registry before emitting any accessor-backed fields.
  const collectedEcho = echo === undefined ? undefined : registry.scrub(echo);
  const requestUrl = snapshots?.resolvedRequestUrl ?? (() => {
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
      const upstreamClipped = typeof size === "number" && size > Buffer.byteLength(value, "utf8");
      const out = redactBodyIn(value, ctx, headerValue(pairs, "content-type"));
      return bodyLimit === undefined ? out : trimClipped(out, bodyLimit, upstreamClipped, registry);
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
    if (snapshots?.boundedRedirects) {
      const unreadable = { url: undefined, location: WITHHELD };
      return Array.from(snapshots.boundedRedirects, (hop) => {
        if (!isPlainRecord(hop)) return unreadable;
        return {
          ...(typeof hop.status === "number" ? { status: hop.status } : {}),
          url: link(hop.url),
          location: WITHHELD,
        };
      });
    }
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
  const diagItems = snapshots?.diagnostics ?? diagnostics;
  const responseField = <Key extends keyof NonNullable<Exchange["response"]>>(name: Key) => {
    try { return response?.[name]; } catch { return undefined; }
  };
  const responseHeaders = responseField("headers");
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
      ...(snapshots?.hasRequestDetails ? { details: diagnostic(snapshots.requestDetails) } : {}),
      ...(snapshots?.requestProto === undefined ? {} : { ["__proto__"]: diagnostic(snapshots.requestProto) }),
    },
    response: response && {
      url: link(responseField("url")),
      headers: fields(responseHeaders, typeof responseFinalBase === "string" ? responseFinalBase : undefined),
      body: withheld ? WITHHELD : body(responseField("body"), responseHeaders, responseField("size")),
      redirects: safeRedirects,
      ...(snapshots?.hasResponseDetails ? { details: diagnostic(snapshots.responseDetails) } : {}),
    },
    diagnostics: diagItems.map(diagnostic),
    sibling: siblingError === undefined ? undefined : { error: diagnostic(siblingError) },
    echo: collectedEcho,
    ...(snapshots?.resultProto === undefined ? {} : { ["__proto__"]: diagnostic(snapshots.resultProto) }),
    ...(secondEcho === undefined ? {} : { secondEcho: registry.scrub(secondEcho) }),
    ...(exchange.name === undefined ? {} : { name: diagnostic(exchange.name) }),
    ...(exchange.path === undefined ? {} : { path: diagnostic(exchange.path) }),
    ...(exchange.error === undefined ? {} : { error: diagnostic(exchange.error) }),
    ...(exchange.status === undefined ? {} : { status: exchange.status }),
    ...(exchange.scrubUrl === undefined ? {} : { scrubbedUrl: registry.scrub(redactUrl(exchange.scrubUrl.ref, { base: exchange.scrubUrl.base, registry })) }),
  };
  for (const field of REPORT_RESULT_LISTS) {
    const lists = snapshots?.resultLists;
    if (!lists || !Object.hasOwn(lists, field)) continue;
    const list = lists[field];
    out[field] = Array.isArray(list) ? Array.from(list, (item: unknown) => {
      if (withholdListFields && item === undefined && (field === "attempts" || field === "assertions")) {
        return undefined;
      }
      if (withheld && isPlainRecord(item)) {
        if (field === "attempts" && typeof item.attempt === "number") {
          return {
            attempt: item.attempt,
            ...(withholdListFields && Object.hasOwn(item, "error") && item.error !== undefined ? { error: WITHHELD } : {}),
          };
        }
        if (field === "assertions" && typeof item.passed === "boolean") {
          return {
            passed: item.passed,
            ...(withholdListFields && Object.hasOwn(item, "expected") && item.expected !== undefined ? { expected: WITHHELD } : {}),
          };
        }
      }
      return diagnostic(item);
    }) : diagnostic(list);
  }
  if (reportMeta) {
    const hasSummary = snapshots?.hasSummary ?? Reflect.has(reportMeta, "summary");
    const summarySnap = snapshots?.hasSummary ? snapshots.summary : (hasSummary ? reportMeta.summary : undefined);
    const hasMeta = snapshots?.hasMetadata ?? Reflect.has(reportMeta, "metadata");
    const metaSnap = snapshots?.hasMetadata ? snapshots.metadata : (hasMeta ? reportMeta.metadata : undefined);
    const hasDuration = snapshots?.hasDuration ?? Reflect.has(reportMeta, "duration");
    const durVal = snapshots?.hasDuration ? snapshots.duration : (hasDuration ? reportMeta.duration : undefined);
    out.reportMeta = {
      collection: reportMeta.collection === undefined || withheld ? undefined : redactTextIn(reportMeta.collection, ctx),
      environment: reportMeta.environment === undefined || withheld ? undefined : redactTextIn(reportMeta.environment, ctx),
      itemName: reportMeta.itemName === undefined || withheld ? undefined : redactTextIn(reportMeta.itemName, ctx),
      itemPath: reportMeta.itemPath === undefined || withheld ? undefined : redactTextIn(reportMeta.itemPath, ctx),
      name: reportMeta.name === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.name, ctx),
      path: reportMeta.path === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.path, ctx),
      error: reportMeta.error === undefined ? undefined : withheld ? WITHHELD : redactTextIn(reportMeta.error, ctx),
      ...(hasDuration ? { duration: typeof durVal === "number" ? durVal : withheld ? WITHHELD : redactTextIn(String(durVal), ctx) } : {}),
      ...(hasSummary ? { summary: emitSummary(summarySnap, hasSummary, ctx, withheld) } : {}),
      ...(hasMeta && !withheld ? { metadata: walkJson(metaSnap, ctx) } : {}),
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

/** Lenient three-round percent/form decode so one malformed escape never disables decoding of other escapes or rows. */
const decodeLenientThree = (text: string): string => {
  let out = text;
  for (let k = 0; k < 3; k += 1) out = formDecode(out);
  return out;
};

/** Checks the parsed host, path segments, safe query parameter, per-row absent parts and relative-reference invariants of a redacted URL output. */
function checkTarget(out: string, spec: TargetCheckSpec): boolean {
  if (spec.absent && spec.absent.some((part) => out.includes(part))) return false;
  if (spec.mustStayRelative && spec.relative && /^[a-z]+:/i.test(out)) return false;
  const want = new URL(spec.ref, spec.hop);
  let got: URL;
  try {
    got = new URL(out, spec.hop);
  } catch {
    const [, authority = "", rest = out] = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/is.exec(out) ?? [];
    got = new URL(rest, "https://unparsable.invalid");
    got.host = authority.slice(authority.lastIndexOf("@") + 1).replace(/[^a-z0-9.-]/gi, "_") || "unparsable.invalid";
  }
  const segments = (url: URL) => url.pathname.split("/");
  const masked = spec.maskedSegment ? segments(want).indexOf(spec.maskedSegment) : -1;
  const keep = (url: URL) => segments(url).filter((_, at) => at !== masked).join("/");
  if (!spec.allowHostDrop && got.host !== want.host) return false;
  if (segments(got).length !== segments(want).length || keep(got) !== keep(want)) return false;
  if (spec.safeParam) {
    const [name, value] = spec.safeParam;
    if (got.searchParams.get(name) !== value) return false;
  }
  return true;
}

/** Checks report output structure at its actual output paths (`results`, `reportMeta.summary`, `reportMeta.duration`, undefined fields). */
function checkReportShape(out: unknown, spec: ReportShapeSpec): boolean {
  const results = (out as { results?: unknown } | undefined)?.results;
  if (spec.resultsLength !== undefined && (!Array.isArray(results) || results.length !== spec.resultsLength)) return false;
  if (spec.resultStatuses !== undefined) {
    if (!Array.isArray(results)) return false;
    const statuses = results.map((item) => (item as { status?: unknown } | undefined)?.status);
    if (!isDeepStrictEqual(statuses, spec.resultStatuses)) return false;
  }
  if (spec.fields && !Object.entries(spec.fields).every(([path, expected]) => isDeepStrictEqual(fieldAt(out, path), expected))) return false;
  if (spec.summaryEquals !== undefined && !isDeepStrictEqual(fieldAt(out, "reportMeta.summary"), spec.summaryEquals)) return false;
  if (spec.durationEquals !== undefined && fieldAt(out, "reportMeta.duration") !== spec.durationEquals) return false;
  if (spec.undefinedPaths !== undefined && !spec.undefinedPaths.every((path) => fieldAt(out, path) === undefined)) return false;
  if (spec.undefinedTailFrom !== undefined && !Object.entries(spec.undefinedTailFrom).every(([path, from]) => {
    const list = fieldAt(out, path);
    if (!Array.isArray(list) || from > list.length) return false;
    for (let i = from; i < list.length; i += 1) if (list[i] !== undefined) return false;
    return true;
  })) return false;
  return true;
}

/** Runs source-code invariants for `apifn.sourceCheck` (source blocks 2197 and 2202). */
export function runSourceCheck(spec: SourceCheckInput): { file: string; check: SourceCheckInput["check"]; passed: boolean } {
  const code = spec.sourceOverride ?? readFileSync(new URL(`../../../../../${spec.file}`, import.meta.url), "utf8");
  if (spec.check === "no-compensator") {
    const forbidden = ["wholeRef", "masksOf", "inPlace", "united", "scrubPiece", "spansIn", "unitePieces", "encodePiece", "relativeIn"];
    const passed = forbidden.every((name) => !new RegExp(`\\b${name}\\b`).test(code));
    return { file: spec.file, check: spec.check, passed };
  }
  const body = (name: string): string => {
    const start = code.indexOf(`function ${name}(`);
    if (start < 0) return "";
    const end = code.indexOf("\n}\n", start);
    return end < 0 ? code.slice(start) : code.slice(start, end);
  };
  const readers = [
    "redactPiece", "redactParams", "redactPathParam", "redactMatrix", "redactOpaquePath",
    "redactSegments", "segmentRef", "redactComponent", "redactRef", "readUrl", "resolved", "emit",
  ];
  const readersClean = readers.every((name) => {
    const text = body(name);
    return text.length > 0 && !/\.scrub\(|\bspans\(/.test(text);
  });
  const noSelfCall = !/\bredactSegments\(/.test(body("redactSegments").slice("function redactSegments(".length));
  return { file: spec.file, check: spec.check, passed: readersClean && noSelfCall };
}

/** The per-output facts a case's options ask for. */
function facts(inputs: unknown[], outputs: unknown[], options: ApiFnOptions, hidden: readonly string[]): Record<string, unknown> {
  const read = options.shown ? outputs.map((out, i) => fieldAt(out, options.shown![i])) : outputs;
  const texts = read.map(textOf);
  const count = (text: string): number => text.split(options.sameCount!).length - 1;
  const details: Record<string, unknown> = {};
  if (options.expected) details.expected = texts.length === options.expected.length && texts.every((text, i) => text === options.expected![i]);
  if (options.frozenExpected) {
    details.frozenExpected = texts.length === options.frozenExpected.length && texts.every((text, i) => text === options.frozenExpected![i]);
  }
  if (options.keeps) {
    details.keeps = texts.length === options.keeps.length && read.every((out, i) => {
      const raw = typeof out === "string" ? out : flatten(out);
      let shown: string;
      if (options.decodedKeeps === "strict-once") {
        try { shown = decodeURIComponent(raw); } catch { return false; }
      } else {
        shown = options.decodedKeeps ? decodeLenientThree(raw) : raw;
      }
      return [options.keeps![i]].flat().every((kept) => shown.includes(kept));
    });
  }
  if (options.absent) {
    let decodeFailed = false;
    const items = outputs.map((out) => {
      const raw = typeof out === "string" ? out : flatten(out);
      if (options.decoded === "strict-safe" || options.decoded === "strict-then-safe") {
        try {
          const step = options.decoded === "strict-then-safe" ? decodeURIComponent(raw) : raw;
          return decodeURIComponent(step.replace(/%(?![0-9a-f]{2})/gi, "%25")).toLowerCase();
        } catch {
          decodeFailed = true;
          return "";
        }
      }
      return (options.decoded ? decodeLenientThree(raw.split(REDACTED).join("")) : raw).toLowerCase();
    });
    details.absent = !decodeFailed && options.absent.every((text) => {
      const needle = text.toLowerCase();
      return items.every((shown) => !shown.includes(needle));
    });
  }
  if (options.parses) details.parses = outputs.every(parses);
  if (options.jsonFields) {
    const entries = Object.entries(options.jsonFields);
    details.jsonFields = outputs.every((out) => {
      const body = bodyOf(out);
      if (typeof body !== "string") return false;
      try {
        const parsed = JSON.parse(body) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        const record = parsed as Record<string, unknown>;
        return entries.every(([key, expected]) => Object.prototype.hasOwnProperty.call(record, key) && isDeepStrictEqual(record[key], expected));
      } catch {
        return false;
      }
    });
  }
  if (options.segments) details.segments = outputs.every((out, i) => sameSegments(inputs[i], out, options.base, options.segments === "masked" ? [] : hidden));
  if (options.member) details.member = outputs.length === options.member.length && outputs.every((out, i) => !options.member![i] || maskedMember(inputs[i], out, options.member![i]));
  if (options.echoed) details.echoed = outputs.length === options.echoed.length && outputs.every((out, i) => (out as { echo?: unknown }).echo === options.echoed![i]);
  if (options.matches) details.matches = outputs.length === options.matches.length && outputs.every((out, i) => new RegExp(options.matches![i]).test(textOf(read[i])));
  if (options.sameCount !== undefined) {
    details.sameCount = outputs.every((out, i) => {
      const outText = options.shown ? textOf(read[i]) : textOf(out);
      const inText = options.shown ? textOf(fieldAt(inputs[i], options.shown[i])) : textOf(inputs[i]);
      return count(outText) === count(inText);
    });
  }
  if (options.targetCheck) {
    details.targetCheck = texts.length === options.targetCheck.length
      && texts.every((text, i) => checkTarget(text, options.targetCheck![i]));
  }
  if (options.reportShape) {
    const specs = Array.isArray(options.reportShape) ? options.reportShape : outputs.map(() => options.reportShape as ReportShapeSpec);
    details.reportShape = outputs.length === specs.length && outputs.every((out, i) => checkReportShape(out, specs[i]!));
  }
  if (options.lifecycleCheck) {
    details.lifecycleCheck = outputs.length === options.lifecycleCheck.length && outputs.every((out, i) => {
      const spec = options.lifecycleCheck![i];
      const record = out as {
        threw?: unknown; errorCalls?: unknown; warnCalls?: unknown; infoCalls?: unknown; debugCalls?: unknown;
        events?: Array<{ level?: string; event?: string; message?: string; payload?: Record<string, unknown> }>;
      };
      if (spec.threw !== undefined && record.threw !== spec.threw) return false;
      if (spec.errorCalls !== undefined && record.errorCalls !== spec.errorCalls) return false;
      if (spec.warnCalls !== undefined && record.warnCalls !== spec.warnCalls) return false;
      if (spec.infoCalls !== undefined && record.infoCalls !== spec.infoCalls) return false;
      if (spec.debugCalls !== undefined && record.debugCalls !== spec.debugCalls) return false;
      const evs = record.events ?? [];
      if (spec.errorEvents !== undefined) {
        const names = evs.filter((e) => e.level === "error").map((e) => e.event);
        if (!isDeepStrictEqual(names, spec.errorEvents)) return false;
      }
      if (spec.hasEvent !== undefined) {
        const matched = spec.hasEvent.every((want) => evs.some((got) => {
          if (got.level !== want.level || got.event !== want.event) return false;
          if (want.message !== undefined && got.message !== want.message) return false;
          if (want.payloadEquals !== undefined && !isDeepStrictEqual(got.payload, want.payloadEquals)) return false;
          if (want.payloadMatch !== undefined) {
            const payload = got.payload ?? {};
            for (const [k, v] of Object.entries(want.payloadMatch)) {
              if (!isDeepStrictEqual(payload[k], v)) return false;
            }
          }
          return true;
        }));
        if (!matched) return false;
      }
      return true;
    });
  }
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

/** Internal emitters for the capture suite and work checks that instrument the redactor. */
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

function redactDirect(entry: string, one: unknown, options: ApiFnOptions, registry: CredentialRegistry | undefined): unknown {
  const config = { redactHeaders: options.redactHeaders, registry };
  switch (entry) {
    case "apifn.redactText": return redactText(one as string, config);
    case "apifn.redactUrl": return redactUrl(one as string, { ...config, base: options.base });
    case "apifn.redactBody": return redactBody(one as string, { ...config, contentType: options.contentType });
    case "apifn.redactHeaders": return redactHeaders(one as Record<string, string>, { ...config, base: options.base });
    case "apifn.redactJsonValue": return redactJsonValue(one, config);
    default: throw new Error(`apifn driver: ${entry} is not a direct entry`);
  }
}

/** One run of a synchronous entry. */
function execute(testCase: RedactionCase, input: unknown, options: ApiFnOptions): DriverRun {
  const names = options.redactHeaders ?? [];
  if (testCase.entry === "apifn.sourceCheck") {
    const result = runSourceCheck(input as SourceCheckInput);
    return { output: result.file, value: result, details: { sourceCheck: result.passed } };
  }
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
    const postCheck = postChecks.get(testCase.id);
    if (postCheck) details.verified = (details.verified !== false) && postCheck(outputs);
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
    const emitted = outputs.map(({ complete: _complete, verified: _verified, errorCalls: _errorCalls, warnCalls: _warnCalls, infoCalls: _infoCalls, debugCalls: _debugCalls, threw: _threw, ...out }) => out);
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
  // The capture suite (and cases opting into internalEmitter) call the internal emitters directly; other direct entries use the public API.
  const captureOnly = testCase.origin.file === "apifn/core/__tests__/redact-capture.test.ts";
  const useInternal = captureOnly || options.internalEmitter === true;
  const emit = emitter(testCase.entry, options);
  const shared = known.length || options.collected !== undefined || options.collectBefore ? registryOf(names, known) : undefined;
  if (options.collected !== undefined) shared!.collectResponse({ headers: { "content-type": "application/json" }, body: options.collected });
  if (options.collectBefore) {
    const { method, body, contentType } = options.collectBefore;
    shared![method]({ headers: { "content-type": contentType }, body });
  }
  const rowRegistry = (index: number): CredentialRegistry | undefined => (
    options.registerBatches
      ? registryFromBatches(names, options.registerBatches[index])
      : options.registers ? registryOf(names, options.registers[index]) : shared
  );
  const rowOptions = (index: number) => (options.bases || options.contentTypes
    ? { ...options, ...(options.bases ? { base: options.bases[index] } : {}), ...(options.contentTypes ? { contentType: options.contentTypes[index] } : {}) }
    : options);
  const rowEmitter = (index: number) => (options.bases || options.contentTypes ? emitter(testCase.entry, rowOptions(index)) : emit);
  const redactWith = (one: unknown, index: number, registry: CredentialRegistry | undefined): unknown => useInternal
    ? rowEmitter(index)(one, contextOf({ redactHeaders: names, registry }))
    : redactDirect(testCase.entry, one, rowOptions(index), registry);
  let walkCaptureOk = true;
  let bodyCaptureOk = true;
  let registryUnmutatedOk = true;
  const redact = (one: unknown, index: number): unknown => {
    if (testCase.entry === "apifn.redactJsonValue" && options.walkCapture) {
      const state = {
        found: [] as unknown[],
        calls: [] as Array<[string | undefined, unknown[], string | undefined]>,
        unparsed: 0,
      };
      const ctx: Context = {
        ...contextOf({ redactHeaders: names, registry: rowRegistry(index) }),
        capture: {
          found: (key, values, kind) => {
            state.found.push(...values);
            state.calls.push([key, [...values], kind]);
          },
          unparsed: () => void (state.unparsed += 1),
        },
      };
      let out: unknown;
      let caught: unknown;
      try {
        out = walkJson(one, ctx);
      } catch (err) {
        caught = err;
      }
      const spec = options.walkCapture;
      if (spec.throws !== undefined) {
        if (caught === undefined || !String(caught).includes(spec.throws)) walkCaptureOk = false;
      } else if (caught !== undefined) {
        walkCaptureOk = false;
      }
      if (spec.unparsed !== undefined && (state.unparsed > 0) !== spec.unparsed) walkCaptureOk = false;
      if (spec.unparsedCount !== undefined && state.unparsed !== spec.unparsedCount) walkCaptureOk = false;
      if (spec.found && !spec.found.every((needle) => state.found.includes(needle))) walkCaptureOk = false;
      if (spec.foundCalls && !spec.foundCalls.every((expected) => state.calls.some((call) => isDeepStrictEqual(call, expected)))) walkCaptureOk = false;
      if (spec.notFoundCalls && spec.notFoundCalls.some((forbidden) => state.calls.some((call) => isDeepStrictEqual(call, forbidden)))) walkCaptureOk = false;
      return out;
    }
    if (testCase.entry === "apifn.redactBody" && options.bodyCapture) {
      const spec = Array.isArray(options.bodyCapture) ? options.bodyCapture[index] : options.bodyCapture;
      const state = { found: [] as unknown[], unparsed: 0 };
      const ctx: Context = {
        ...contextOf({ redactHeaders: names, registry: rowRegistry(index) }),
        capture: { found: (_key, values) => void state.found.push(...values), unparsed: () => void (state.unparsed += 1) },
      };
      const out = redactBodyIn(one as string, ctx, rowOptions(index).contentType);
      if (!spec) {
        bodyCaptureOk = false;
      } else {
        if (spec.unparsed !== undefined && (state.unparsed > 0) !== spec.unparsed) bodyCaptureOk = false;
        if (spec.found && !spec.found.every((needle) => state.found.includes(needle))) bodyCaptureOk = false;
      }
      return out;
    }
    if (options.registryUnmutated) {
      const supplied = rowRegistry(index) ?? createCredentialRegistry(names);
      const out = redactWith(one, index, supplied);
      if (!options.registryUnmutated.every((probe) => supplied.scrub(probe) === probe)) registryUnmutatedOk = false;
      return out;
    }
    return redactWith(one, index, rowRegistry(index));
  };
  const isCapped = (one: unknown, index: number, registry: CredentialRegistry | undefined): boolean => {
    let unparsed = false;
    rowEmitter(index)(one, { ...contextOf({ redactHeaders: names, registry }), capture: { found: () => undefined, unparsed: () => void (unparsed = true) } });
    return unparsed;
  };
  const isStructural = (one: unknown, index: number): boolean => (
    isCapped(one, index, rowRegistry(index)) || JSON.stringify(redactWith(one, index, createCredentialRegistry(names))) !== JSON.stringify(one)
  );
  // A parsed value is one input (a root array included), unless `batchJson` explicitly batches separate JSON inputs.
  const rows = testCase.entry === "apifn.redactJsonValue" && !options.batchJson ? [input] : each<unknown>(input);
  const outputs = rows.map(redact);
  const value = rows === input ? outputs : outputs[0];
  // As the capture test checks a header: each field on its own, in its own context, its value as the input and its own output.
  const fields = (one: unknown): Array<[string, (ctx: Context) => string]> => testCase.entry === "apifn.redactHeaders"
    ? Object.entries(one as Record<string, string>).map(([name, field]) => [field, (ctx) => redactHeaderMap({ [name]: field }, ctx, options.base)[name]!])
    : [[one as string, (ctx) => emit(one, ctx) as string]];
  const details = facts(rows, outputs, options, hidden);
  if (options.walkCapture) details.walkCapture = walkCaptureOk;
  if (options.bodyCapture) {
    if (Array.isArray(options.bodyCapture) && options.bodyCapture.length !== rows.length) bodyCaptureOk = false;
    details.bodyCapture = bodyCaptureOk;
  }
  if (options.registryUnmutated) details.registryUnmutated = registryUnmutatedOk;
  if (options.headerMapCheck) {
    const freshRows = isBuilder(testCase.input) ? each<unknown>(testCase.input.build()) : rows;
    details.headerMapCheck = freshRows.length === options.headerMapCheck.length && freshRows.every((one, i) => {
      const spec = options.headerMapCheck![i]!;
      const map = readHeaderMap(one);
      if (map.complete !== spec.complete) return false;
      if (spec.headers && !isDeepStrictEqual(map.headers, spec.headers)) return false;
      if (spec.sortedHeaders && !isDeepStrictEqual([...map.headers].sort(), spec.sortedHeaders)) return false;
      if (spec.containsHeaders && !spec.containsHeaders.every((pair) => map.headers.some((got) => isDeepStrictEqual(got, pair)))) return false;
      if (spec.absent && spec.absent.some((needle) => JSON.stringify(map.headers).includes(needle))) return false;
      if (spec.unparsed !== undefined) {
        const capRow = isBuilder(testCase.input) ? each<unknown>(testCase.input.build())[i] : one;
        let unparsed = 0;
        redactHeaderMap(capRow, { ...contextOf({ redactHeaders: names, registry: rowRegistry(i) }), capture: { found: () => undefined, unparsed: () => void (unparsed += 1) } }, rowOptions(i).base);
        if ((unparsed > 0) !== spec.unparsed) return false;
      }
      return true;
    });
  }
  if (options.formClass) {
    details.formClass = rows.length === options.formClass.length
      && rows.every((one, i) => isFormBody(one as string, rowOptions(i).contentType) === options.formClass![i]);
  }
  const postCheck = postChecks.get(testCase.id);
  if (postCheck) details.verified = postCheck(outputs);
  // Marker provenance compares text, so it does not apply to a parsed value.
  if (options.provenance !== false && testCase.entry !== "apifn.redactJsonValue") {
    details.provenance = rows.every((one) => fields(one).every(([text, run]) => provenance(text, run, names)));
  }
  if (options.unchanged) details.unchanged = rows.every((one, index) => outputs[index] === one);
  if (options.suffixCheck) {
    const { suffix, present } = options.suffixCheck;
    details.suffixCheck = outputs.every((out, index) => !present[index] || isStructural(rows[index], index) || textOf(out).includes(suffix));
  }
  if (options.stable) {
    if (options.stable === "uncapped") {
      details.stable = outputs.every((out, index) => (
        isStructural(rows[index], index)
        || isCapped(out, index, rowRegistry(index))
        || JSON.stringify(redact(out, index)) === JSON.stringify(out)
      ));
    } else {
      const check = Array.isArray(options.stable) ? options.stable : rows.map(() => true);
      details.stable = outputs.every((out, index) => !check[index] || JSON.stringify(redact(out, index)) === JSON.stringify(out));
    }
  }
  return { output: flatten(value), value, details };
}

/** The redactor operation a work block times, its setup done here, outside the timing. */
function operation(testCase: RedactionCase, input: unknown, options: ApiFnOptions, work: Work): () => void {
  const names = options.redactHeaders ?? [];
  const known = testCase.context?.knownSecrets ?? [];
  if (testCase.entry === "apifn.registry") {
    const seq = input as Sequence;
    return () => void scrubSequence(createCredentialRegistry(names), seq);
  }
  const registry = known.length || testCase.entry === "apifn.collectThenScrub" ? registryOf(names, known) : undefined;
  if (testCase.entry === "apifn.collectThenScrub") {
    const exchange = input as Exchange;
    if (!work.only) return () => void collectThenScrub(exchange, registry!, names, options.report, options);
    return () => {
      try {
        if (work.only === "request") registry!.collectRequest(exchange.request!);
        else registry!.collectResponse(exchange.response!);
      } catch {
        // Incomplete by contract; only the time matters here.
      }
    };
  }
  if (work.publicRedactor || testCase.entry === "apifn.redactText") {
    return () => void redactDirect(testCase.entry, input, options, registry);
  }
  const emit = emitter(testCase.entry, options);
  return () => void emit(input, contextOf({ redactHeaders: names, registry }));
}

/** Deterministic URL-parse character count (L2130). */
function urlChars(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  const count = (row: unknown): number => {
    const run = operation(testCase, row, options, work);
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
    const run = operation(testCase, row, options, work);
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

/** Frozen block's fastest-of-three timing protocol: includes input construction, no warm-up, floor on both sizes. */
function fastestThree(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  const { sizes: [small, big], at, minBaseMs = 0.05, maxRatio = 24 } = work;
  const fastest = (n: number): number => Math.max(
    minBaseMs,
    Math.min(...[0, 1, 2].map(() => {
      const started = performance.now();
      for (const row of each(at(n))) operation(testCase, row, options, work)();
      return performance.now() - started;
    })),
  );
  return fastest(big) / fastest(small) < maxRatio;
}

/** Deterministic scrub-call ratio for masked-key collision naming (L3418). */
function scrubCalls(work: Work): boolean {
  const measure = (n: number): number => {
    const { body, registry, expectedKeys } = work.at(n) as { body: unknown; registry: CredentialRegistry; expectedKeys: number };
    let calls = 0;
    const orig = registry.scrub.bind(registry);
    registry.scrub = (text: string) => ((calls += 1), orig(text));
    const out = redactJsonValue(body, { registry }) as Record<string, unknown>;
    if (Object.keys(out).length !== expectedKeys) return Number.POSITIVE_INFINITY;
    return calls;
  };
  const [small, big] = work.sizes;
  return measure(big) / measure(small) < (work.maxRatio ?? 16);
}

/** Deterministic scrub-character scaling across walkJson and dropped-member pass (L3968). */
function scrubChars(work: Work): boolean {
  const proto = Object.getPrototypeOf(createCredentialRegistry()) as { scrub(text: string): string };
  const measure = (n: number): number => {
    const { body, registry, expectedKeys, absent } = work.at(n) as { body: string; registry: CredentialRegistry; expectedKeys: number; absent: string };
    const original = proto.scrub;
    let chars = 0;
    proto.scrub = function (this: unknown, text: string) {
      chars += text.length;
      return original.call(this, text);
    };
    let out = "";
    try {
      out = redactBody(body, { contentType: "application/json", registry }) ?? "";
    } finally {
      proto.scrub = original;
    }
    const parsed = JSON.parse(out) as Record<string, Record<string, unknown>>;
    if (!Object.values(parsed).every((obj) => Object.keys(obj).length === expectedKeys) || out.includes(absent)) return Number.POSITIVE_INFINITY;
    return chars / (body.length + out.length);
  };
  const [small, big] = [measure(work.sizes[0]), measure(work.sizes[1])];
  return big < small * 1.5 && big < 10;
}

/** Counts every property read and lets native string methods run on the original text. */
function countStringReads<T>(text: string, scan: (value: string) => T): { result: T; reads: number } {
  let reads = 0;
  const observed = new Proxy(new String(text), {
    get(target, property) {
      reads += 1;
      const value: unknown = Reflect.get(target, property);
      if (typeof value === "function") return (value as (...args: unknown[]) => unknown).bind(text);
      return value;
    },
  });
  const result = scan(observed as unknown as string);
  return { result, reads };
}

/** Deterministic Proxy read count for isFormBody across sizes (L4306). */
function formProxyReads(work: Work): boolean {
  return work.sizes.every((n) => {
    const rows = work.at(n) as Array<{ contentType: string; expected: boolean | "both" | undefined }>;
    return rows.every(({ contentType, expected }) => {
      const { result, reads } = countStringReads(contentType, (value) => isFormBody("a=1", value));
      return result === expected && reads <= 6 * contentType.length + 64;
    });
  });
}

/** Deterministic Array method visit count for isFormBody across sizes (L4478). */
function formArrayVisits(work: Work): boolean {
  const methods = ["every", "some", "includes", "filter", "map", "forEach", "find", "indexOf"] as const;
  return work.sizes.every((n) => {
    const contentType = work.at(n) as string;
    const originals = methods.map((name) => Array.prototype[name]);
    let visited = 0;
    methods.forEach((name, k) => {
      (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
        visited += this.length;
        return (originals[k] as (...rest: unknown[]) => unknown).apply(this, args);
      };
    });
    let result: unknown;
    try {
      result = isFormBody("a=1", contentType);
    } finally {
      methods.forEach((name, k) => void ((Array.prototype as unknown as Record<string, unknown>)[name] = originals[k]));
    }
    return result === "both" && visited <= 12 * n + 64;
  });
}

/**
 * The source's work checks: timing (8x takes under 24x), URL-parse characters, View characters, batch ratio,
 * scrub calls/chars, or Content-Type proxy/array visit counts.
 */
function linear(testCase: RedactionCase, options: ApiFnOptions, work: Work): boolean {
  if (work.mode === "url-chars") return urlChars(testCase, options, work);
  if (work.mode === "view-chars") return viewChars(testCase, options, work);
  if (work.mode === "batch-ratio") return batchRatio(options, work);
  if (work.mode === "fastest-3") return fastestThree(testCase, options, work);
  if (work.mode === "scrub-calls") return scrubCalls(work);
  if (work.mode === "scrub-chars") return scrubChars(work);
  if (work.mode === "form-proxy-reads") return formProxyReads(work);
  if (work.mode === "form-array-visits") return formArrayVisits(work);
  const { sizes: [small, big], at, minBaseMs = 0.05, maxRatio = 24 } = work;
  const elapsed = (input: unknown): number => {
    const run = operation(testCase, input, options, work);
    const started = performance.now();
    run();
    return performance.now() - started;
  };
  const larger = each(at(big));
  const scales = (row: unknown, bigger: unknown): boolean => {
    elapsed(row); // warm-up
    const base = Math.max(minBaseMs, Math.min(elapsed(row), elapsed(row), elapsed(row)));
    return [0, 1, 2, 3, 4].some(() => elapsed(bigger) / base < maxRatio);
  };
  return each(at(small)).every((row, i) => scales(row, larger[i]));
}

/** The ApiFn core redactor and the collection runner's own redactor, both loaded from dev's sources. */
export const apifnDriver: Driver = {
  product: "apifn",
  mode: "redact",
  entries: [
    "apifn.redactText", "apifn.redactUrl", "apifn.redactBody", "apifn.redactHeaders", "apifn.redactJsonValue",
    "apifn.collect", "apifn.collectThenScrub", "apifn.registry", "apifn.runCollection", "apifn.sourceCheck",
  ],
  implementation: "@apifn/core 0.4.5 (apifn/core/src/redact.ts on dev with API-80, API-71 and PR #1397) and @apifn/collections 0.0.9 (runner source on dev)",
  available: async () => true,
  run: async (testCase, input) => {
    // Every run is synchronous; yield so a long floor run still answers the test runner between cases.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const options = (testCase.context?.options ?? {}) as ApiFnOptions;
    if (testCase.entry === "apifn.runCollection") return runReport(input as RunnerInput, options);
    const work = workInputs.get(testCase.id);
    if (work?.mode === "fastest-3") {
      const linearResult = linear(testCase, options, work);
      const run = execute(testCase, input, options);
      run.details = { ...run.details, linear: linearResult };
      return run;
    }
    const run = execute(testCase, input, options);
    if (work) run.details = { ...run.details, linear: linear(testCase, options, work) };
    return run;
  },
};
