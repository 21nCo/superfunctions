/**
 * The reporting boundary for ApiFn run results (API-41): copies a result field
 * by field, collects its credentials into the run registry, then sanitizes it
 * with the redaction engine in redact.ts. Used by the collections runner, its
 * JSON, JUnit and console reporters, and the LogFn integration.
 */

import {
  DEFAULT_BODY_LIMIT,
  REDACTED,
  WITHHELD,
  contextOf,
  danglingPrefix,
  finalUrl,
  headerValue,
  redactBodyIn,
  redactHeaderMap,
  redactTextIn,
  readHeaderMap,
  safe,
  urlIn,
  walkJson,
  type Context,
  type CredentialRegistry,
  type RedactionOptions,
} from "./redact.js";
import { isCredentialCookie, isOpaqueValue } from "./redact-keys.js";
import { READ_CAP, listLength, ownKeys } from "./header-map.js";

// ---------------------------------------------------------------------------

/** The longest prefix of text whose UTF-8 encoding fits in maxBytes, and its size in bytes. */
function utf8Prefix(text: string, maxBytes: number): { text: string; bytes: number } {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
    if (bytes + size > maxBytes) return { text: text.slice(0, i), bytes };
    bytes += size;
    if (pair) i += 1;
  }
  return { text, bytes };
}

/** The longest prefix of text whose UTF-8 encoding fits in maxBytes, never splitting a character (a lone surrogate is 3 bytes, as Buffer.byteLength counts it). */
export function truncateUtf8(text: string, maxBytes: number): string {
  return utf8Prefix(text, maxBytes).text;
}

/**
 * A redacted body capped at limit bytes. A body cut in this pass or before it (wasCut, or upstream) also loses an end that begins a known value: what a cut through a
 * value left behind. The cap holds after that trim.
 */
function capBody(text: string, limit: number, registry: CredentialRegistry, wasCut: boolean): { text: string; cut: boolean } {
  const capped = Number.isFinite(limit) ? utf8Prefix(text, limit) : { text };
  const cut = wasCut || capped.text.length < text.length;
  return { text: cut ? capped.text.slice(0, capped.text.length - danglingPrefix(registry, capped.text)) : capped.text, cut };
}

/**
 * A body this module already sanitized, scrubbed of values known since: a JSON body by its structure (string contents
 * and member names only, so {"ok":false} stays valid JSON whatever is known), any other body (a cut one included) as text.
 */
function rescrub(body: string, ctx: Context): string {
  const parsed = safe(() => ({ value: JSON.parse(body) as unknown }), undefined);
  return parsed ? (JSON.stringify(walkJson(parsed.value, ctx), null, 2) ?? REDACTED) : ctx.registry.scrub(body);
}

/** Sanitized results whose response body was cut at bodyLimit (in the pass that produced them or an earlier one). */
const cutBodies = new WeakSet<object>();

/** Results this module produced: sanitizing one again only re-applies the registry to its bodies (never re-parses a cut body). */
const sanitizedResults = new WeakSet<object>();

export interface SanitizeOptions extends RedactionOptions {
  /** Largest response body kept, in UTF-8 bytes, after redaction (default 10 MiB). */
  bodyLimit?: number;
  /** The caller could not read part of the exchange's credential provenance: withhold every derived value. */
  provenanceIncomplete?: boolean;
  /**
   * The result is one this module already sanitized (a runner applying a later registry): bodies, which may have
   * been cut at bodyLimit, are only scrubbed of known values instead of being parsed again.
   */
  resanitize?: boolean;
}

type Loose = Record<string, unknown>;

function field<T>(work: () => T): T | string {
  return safe(work, WITHHELD);
}

/** Plain, redacted data: text by the Layer 2 passes, a known value as a marker, objects by walkJson (no functions or toJSON hooks). */
function sanitizeValue(value: unknown, ctx: Context): unknown {
  // A bigint's decimal text is scrubbed as a string is (a numeric credential returned as BigInt).
  if (typeof value === "string" || typeof value === "bigint") return redactTextIn(String(value), ctx);
  if (ctx.registry.has(value)) return REDACTED;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  return value !== null && typeof value === "object" ? walkJson(value, ctx) : value;
}

/** Array.isArray that never throws: undefined for a node whose shape cannot be read (a revoked proxy). */
const arrayShape = (value: unknown): boolean | undefined => safe(() => Array.isArray(value), undefined);
const isRecord = (value: unknown): value is Loose => value !== null && typeof value === "object" && arrayShape(value) === false;
/** Defines an own data member (an own __proto__ member stays a member; assignment would set the prototype). */
const define = (target: object, key: string, value: unknown): void => void Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });

/** @internal Shared with the LogFn sink. Each own enumerable member of value read once on its own into a plain copy; an unreadable key, descriptor or member calls lost. */
export function readMembers(value: unknown, lost: () => void): Loose | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const data: Loose = {};
  for (const key of ownKeys(value, lost)) {
    const read = safe(() => ({ item: (value as Loose)[key] }), undefined);
    if (read) define(data, key, read.item);
    else lost();
  }
  return data;
}

/** Each slot of a list read on its own (an unreadable one is undefined and calls lost); undefined when value is not a list. */
function readSlots(value: unknown, lost: () => void): Array<{ item: unknown } | undefined> | undefined {
  const array = arrayShape(value);
  if (array === undefined) lost();
  if (!array) return undefined;
  // The length is read once and capped (one past the cap, or not an integer in range, is lost provenance).
  const { count, complete } = listLength(value as object);
  if (!complete) lost();
  return Array.from({ length: count }, (_, i) => safe(() => ({ item: (value as unknown[])[i] }), undefined) ?? void lost());
}

/** A run result copied field by field before anything else reads it; broken is set when any part could not be read. */
interface Prepared {
  source: Loose;
  request?: Loose;
  response?: Loose;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  /** The header fields as read, one per field: collected and redacted each on its own, joined only for display. */
  requestFields?: Array<[string, string]>;
  responseFields?: Array<[string, string]>;
  redirects?: Loose[];
  lists: Record<"warnings" | "attempts" | "assertions", unknown[] | undefined>;
  requestUrl?: string;
  broken: boolean;
  copies: Map<object, unknown>;
}

/**
 * Copies a result and collects its credentials. Provenance is incomplete (broken) when a field cannot be read, or
 * when a response's header map is not an object, its redirects are not a list, or a hop's url or location is not text.
 */
function prepare(result: unknown, ctx: Context): Prepared {
  let broken = false;
  const unreadable = (): void => void (broken = true);
  const read = (value: unknown): Loose | undefined => readMembers(value, unreadable);
  // Each slot is read on its own: an unreadable one never hides its readable siblings from collection.
  const list = (value: unknown): unknown[] | undefined => readSlots(value, unreadable)?.map((slot) => slot?.item).map((item) => (isRecord(item) ? (read(item) ?? {}) : item));
  // A header map is read through the API its shape supports; any other shape leaves its credentials unknown.
  const fieldsOf = (value: unknown): Array<[string, string]> | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    const map = readHeaderMap(value);
    if (!map.complete) broken = true;
    return map.headers;
  };
  const copies = new Map<object, unknown>(); // One snapshot of every node below the copied fields (a parsed body too), shared by collect and emit.
  const source = read(result) ?? {};
  const request = read(source.request);
  const response = read(source.response);
  for (const exchange of [request, response]) if (isRecord(exchange) && typeof exchange.body === "object") exchange.body = snapshot(exchange.body, () => (broken = true), copies);
  // A response that is there but is not an object (a primitive) cannot be read: its credentials are unknown.
  if (source.response !== undefined && (source.response === null || typeof source.response !== "object")) broken = true;
  // A client that could not read its response says so (HttpClientResponse.incomplete), whoever passes the response on.
  // Read from the response itself, so a non-enumerable member the copy skipped still counts.
  if (response && safe(() => (source.response as { incomplete?: unknown }).incomplete === true, true)) broken = true;
  const redirects = response && list(response.redirects)?.map((record) => read(record) ?? {});
  if (response && (response.headers === null || typeof response.headers !== "object" || (response.redirects !== undefined && !redirects))) broken = true;
  if (request && request.headers !== undefined && (request.headers === null || typeof request.headers !== "object")) broken = true;
  if (redirects?.some((hop) => typeof hop.url !== "string" || typeof hop.location !== "string")) broken = true;
  const requestFields = request && fieldsOf(request.headers);
  const responseFields = response && fieldsOf(response.headers);
  const prepared: Prepared = {
    source,
    request,
    response,
    requestFields,
    responseFields,
    requestHeaders: requestFields && joinHeaders(requestFields),
    responseHeaders: responseFields && joinHeaders(responseFields),
    redirects,
    lists: { warnings: list(source.warnings), attempts: list(source.attempts), assertions: list(source.assertions) },
    requestUrl: typeof request?.url === "string" ? request.url : typeof source.url === "string" ? source.url : undefined,
    broken: false,
    copies,
  };
  // Collected field by field (two Set-Cookie fields never merge into one value); a URL that does not parse throws here.
  // Every collector runs whatever an earlier one did, so one unreadable source never hides another's credentials.
  const collected = [
    () => typeof source.url === "string" && ctx.registry.collectRequest({ url: source.url }),
    () => request && ctx.registry.collectRequest({ ...request, url: request.url ?? prepared.requestUrl, headers: requestFields }), // the base emit resolves headers against
    () => response && ctx.registry.collectResponse({ ...response, headers: responseFields, redirects, url: prepared.requestUrl }),
  ].map((work) => safe(() => (work(), true), false));
  prepared.broken = broken || collected.includes(false);
  // Every other field is collected by the emitter itself, run once in collect mode before any field is emitted.
  emit(prepared, ctx, 0, false, false, true);
  return prepared;
}

/** Registers what the emitter masks in a plain value ([value]: never under a list's name), from its snapshot; an unreadable node or a collector throw calls lost. */
function register(item: unknown, ctx: Context, lost: () => void, copies: Map<object, unknown>): undefined {
  if (item !== undefined && !safe(() => (ctx.registry.collectResponse({ body: [snapshot(item, lost, copies)] }), true), false)) lost();
  return undefined;
}

/** A plain copy of value (own enumerable members, shared references and cycles kept), without recursion; a node already in copies (a copy maps to itself) is never read again; an unreadable member calls lost. */
function snapshot(value: unknown, lost: () => void, copies = new Map<object, unknown>()): unknown {
  const pending: Array<[object, Loose]> = [];
  const own = (node: object, copy: Loose): Loose => (copies.set(node, copy).set(copy, copy), copy);
  // A node whose shape cannot be read, or one past the cap, is lost and never scheduled (no member of it is read).
  const copyOf = (node: unknown): unknown => {
    if (node === null || typeof node !== "object" || copies.has(node)) return node === null || typeof node !== "object" ? node : copies.get(node);
    const array = arrayShape(node);
    if (array === undefined || copies.size >= READ_CAP) return lost();
    pending.push([node, own(node, array ? ([] as unknown as Loose) : {})]);
    return copies.get(node);
  };
  const root = copyOf(value);
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, copy] = next;
    for (const key of ownKeys(node, lost)) {
      const read = safe(() => ({ item: (node as Loose)[key] }), undefined);
      if (read) define(copy, key, copyOf(read.item));
      else lost();
    }
  }
  return root;
}

/** A display map of header fields: repeated Set-Cookie fields joined by a line break, others by a comma; names are own properties. */
function joinHeaders(fields: Array<[string, string]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of fields) {
    const previous = Object.hasOwn(out, name) ? out[name] : undefined;
    const joined = previous === undefined ? value : `${previous}${name.toLowerCase() === "set-cookie" ? "\n" : ", "}${value}`;
    Object.defineProperty(out, name, { value: joined, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const STATUSES = new Set(["passed", "failed", "skipped", "error"]);

const WITHHELD_FROM_REPORT = "the response body and values derived from it are withheld from the report.";
/**
 * The runner's fixed warnings about incomplete provenance: the only warnings a result with incomplete provenance
 * keeps (any other warning text may carry a value the run could not collect).
 */
export const PROVENANCE_WARNINGS = Object.freeze({
  headers: `Response headers could not be read; ${WITHHELD_FROM_REPORT}`,
  redirects: `Response redirects could not be read; ${WITHHELD_FROM_REPORT}`,
  hop: `Response headers of a redirect hop could not be read; ${WITHHELD_FROM_REPORT}`,
  body: `Response body could not be read; ${WITHHELD_FROM_REPORT}`,
  collection: `Credentials in the exchange could not be collected; ${WITHHELD_FROM_REPORT}`,
});
const PROVENANCE_WARNING_SET = new Set<unknown>(Object.values(PROVENANCE_WARNINGS));
/** An HTTP method token (kept under incomplete provenance; a method is never derived from a response). */
const METHOD = /^[A-Za-z]{1,16}$/;
/** Report and summary members kept as numbers. */
const COUNT_KEYS = new Set(["total", "passed", "failed", "skipped", "errors", "duration"]);

/**
 * Builds the sanitized result as plain data: known fields by their rules, every other field by walkJson. When any
 * part of the result's credential provenance could not be read (broken), only an allow-list is kept: the status,
 * status codes, sizes, durations, attempt numbers, assertion outcomes, an HTTP method token, header names and the
 * runner's provenance warnings. Every other value (names, paths, URLs, header values, bodies, errors, assertion
 * text, unknown members, a non-number where a number belongs) is withheld.
 */
function emit(prepared: Prepared, ctx: Context, bodyLimit: number, resanitize = false, wasCut = false, collect = false): Loose {
  const { source, request, response, requestHeaders, responseHeaders, requestFields, responseFields, redirects, lists, requestUrl } = prepared;
  const broken = prepared.broken && !collect;
  const lost = (): void => void (prepared.broken = true);
  const value = (item: unknown): unknown => (collect ? register(item, ctx, lost, prepared.copies) : field(() => sanitizeValue(snapshot(item, lost, prepared.copies), ctx)));
  const derived = (item: unknown): unknown => (broken && item !== undefined ? WITHHELD : value(item));
  /** A member of an allow-listed type stays; any other value is sanitized, or withheld under incomplete provenance. */
  const kept = (item: unknown, type: string): unknown => (typeof item === type ? item : derived(item));
  const url = (item: unknown, base?: unknown): unknown =>
    broken && item !== undefined ? WITHHELD : typeof item !== "string" ? value(item) : collect ? undefined : field(() => urlIn(item, ctx, typeof base === "string" ? base : undefined));
  /** Withholds every member's value under incomplete provenance (the names stay, scrubbed of known values). */
  const withheld = (item: Loose): Loose => (broken ? Object.fromEntries(Object.keys(item).map((key) => [ctx.registry.scrub(key), WITHHELD])) : item);
  /** The fields of item not named in known, sanitized as JSON (credential members redacted, functions dropped). */
  const rest = (item: Loose, known: readonly string[]): Loose => {
    const extra: Loose = {};
    for (const [key, entry] of Object.entries(item)) if (!known.includes(key)) define(extra, key, entry);
    if (broken) return withheld(extra);
    const out = value(extra);
    return isRecord(out) ? out : {};
  };
  const record = (item: unknown, build: (entry: Loose) => Loose): unknown => (isRecord(item) ? build(item) : derived(item));
  let cut = false;
  const body = (item: unknown, headers: Record<string, string> | undefined, limit = Number.POSITIVE_INFINITY, size?: unknown): unknown => {
    if (item === undefined || broken || collect) return item === undefined || collect ? undefined : WITHHELD;
    if (typeof item !== "string") return value(item);
    const contentType = headerValue(Object.entries(headers ?? {}), "content-type");
    // A body the runner clipped before this boundary (its original size, in bytes, exceeds the text) is a cut body too.
    const clipped = typeof size === "number" && size > utf8Prefix(item, Number.POSITIVE_INFINITY).bytes;
    return field(() => {
      const capped = capBody(resanitize ? rescrub(item, ctx) : redactBodyIn(item, ctx, contentType), limit, ctx.registry, wasCut || clipped);
      cut = capped.cut;
      return capped.text;
    });
  };
  const out: Loose = rest(source, ["name", "path", "method", "url", "status", "statusCode", "duration", "error", "warnings", "attempts", "assertions", "request", "response"]);
  const method = (item: unknown): unknown => (broken && !(typeof item === "string" && METHOD.test(item)) ? derived(item) : value(item));
  for (const key of ["name", "path"]) if (key in source) out[key] = derived(source[key]);
  if ("method" in source) out.method = method(source.method);
  if ("url" in source) out.url = url(source.url);
  if ("status" in source) out.status = STATUSES.has(source.status as string) ? source.status : derived(source.status);
  for (const key of ["statusCode", "duration"]) if (key in source) out[key] = kept(source[key], "number");
  if ("error" in source) out.error = derived(source.error);
  const warning = (item: unknown): unknown => (broken && !PROVENANCE_WARNING_SET.has(item) ? WITHHELD : value(item));
  if ("warnings" in source) out.warnings = lists.warnings ? lists.warnings.map(warning) : derived(source.warnings);
  if ("attempts" in source) {
    out.attempts = lists.attempts
      ? lists.attempts.map((item) =>
          record(item, (attempt) => ({
            ...rest(attempt, ["attempt", "statusCode", "duration", "error"]),
            ...Object.fromEntries(["attempt", "statusCode", "duration"].filter((key) => key in attempt).map((key) => [key, kept(attempt[key], "number")])),
            ...("error" in attempt ? { error: derived(attempt.error) } : {}),
          })),
        )
      : derived(source.attempts);
  }
  if ("assertions" in source) {
    out.assertions = lists.assertions
      ? lists.assertions.map((item) =>
          record(item, (assertion) => {
            const next: Loose = { ...rest(assertion, ["name", "passed", "expected", "actual", "error"]) };
            if ("name" in assertion) next.name = derived(assertion.name);
            if ("passed" in assertion) next.passed = kept(assertion.passed, "boolean");
            for (const key of ["expected", "actual", "error"] as const) if (key in assertion) next[key] = derived(assertion[key]);
            return next;
          }),
        )
      : derived(source.assertions);
  }
  if (request) {
    out.request = {
      ...rest(request, ["method", "url", "headers", "body"]),
      ...("method" in request ? { method: method(request.method) } : {}),
      url: url(request.url),
      headers: field(() =>
        broken
          ? Object.fromEntries(Object.keys(requestHeaders ?? {}).map((name) => [ctx.registry.scrub(name), WITHHELD]))
          : collect ? {} : redactHeaderMap(requestFields ?? [], ctx, requestUrl),
      ),
      ...(request.body === undefined ? {} : { body: body(request.body, requestHeaders) }),
    };
  } else if ("request" in source) out.request = derived(source.request);
  if (response) {
    out.response = {
      ...rest(response, ["status", "headers", "body", "size", "redirects"]),
      ...Object.fromEntries(["status", "size"].filter((key) => key in response).map((key) => [key, kept(response[key], "number")])),
      // Under incomplete provenance every response header value is derived from the response: only names stay.
      headers: field(() =>
        broken
          ? Object.fromEntries(Object.keys(responseHeaders ?? {}).map((name) => [ctx.registry.scrub(name), WITHHELD]))
          : collect ? {} : redactHeaderMap(responseFields ?? [], ctx, finalUrl(requestUrl, redirects ?? [])),
      ),
      body: body(response.body, responseHeaders, bodyLimit, response.size),
      ...(redirects
        ? {
            redirects: redirects.map((hop) => ({
              ...rest(hop, ["status", "url", "location", "duration"]),
              ...Object.fromEntries(["status", "duration"].filter((key) => key in hop).map((key) => [key, kept(hop[key], "number")])),
              url: url(hop.url),
              location: broken ? WITHHELD : url(hop.location, hop.url),
            })),
          }
        : "redirects" in response
          ? { redirects: derived(response.redirects) }
          : {}),
    };
  } else if ("response" in source) out.response = derived(source.response);
  if (collect) return out;
  sanitizedResults.add(out);
  if (cut) cutBodies.add(out);
  return out;
}

/**
 * Sanitizes one run result for reporting: URLs, headers and bodies by
 * structure, every text field (names and paths included) by the Layer 2
 * passes, and every credential value the result or the run registry knows
 * wherever it appears, URL fields included. A field that cannot be sanitized
 * is withheld; this never throws.
 */
export function sanitizeRequestResult<T extends object>(result: T, options: SanitizeOptions = {}): T {
  const ctx = contextOf(options);
  const prepared = prepare(result, ctx);
  prepared.broken ||= options.provenanceIncomplete === true;
  return emit(prepared, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT, options.resanitize === true || sanitizedResults.has(result), cutBodies.has(result)) as T;
}

/**
 * Sanitizes a run report: its collection and environment names and every result, after collecting the
 * credentials of all results, so a value one result reveals is scrubbed from every other (idempotent;
 * reporters may apply it to an already sanitized report).
 */
export function sanitizeRunReport<T extends object>(report: T, options: SanitizeOptions = {}): T {
  const ctx = contextOf(options);
  // Report members and result slots are each read once, on their own, into the snapshot collected and emitted. Any
  // loss at the report level (an unreadable member or slot, the snapshot cap, a caller's provenanceIncomplete) withholds
  // every result and report-level text (only the counts stay); readable siblings are still collected.
  let unread = options.provenanceIncomplete === true;
  const [lost, copies] = [() => void (unread = true), new Map<object, unknown>()];
  const source = readMembers(report, lost) ?? {};
  const results = "results" in source ? readSlots(source.results, lost) : undefined;
  const prepared = results?.map((slot) =>
    slot && { again: isRecord(slot.item) && sanitizedResults.has(slot.item), wasCut: isRecord(slot.item) && cutBodies.has(slot.item), item: prepare(slot.item, ctx) },
  );
  // Every member but the results is sanitized as JSON (names and values, a credential-named member by key), with the
  // run's counts and duration kept as numbers.
  const counts = (entry: unknown): Loose =>
    isRecord(entry) ? Object.fromEntries(Object.entries(entry).filter(([name, count]) => COUNT_KEYS.has(name) && typeof count === "number")) : {};
  const plain = (entry: Loose, keep: Loose): Loose => {
    const extra = Object.fromEntries(Object.entries(entry).filter(([name]) => !(name in keep)));
    const sanitized = field(() => walkJson(extra, ctx));
    return { ...(isRecord(sanitized) ? sanitized : {}), ...keep };
  };
  const members = Object.fromEntries(Object.entries(source).filter(([key]) => key !== "results" && key !== "summary"));
  // The summary first: its counts are read before the members can exhaust the snapshot cap (the members' are read above).
  const [summary, snapshotMembers] = [source.summary, members].map((entry) => snapshot(entry, lost, copies));
  for (const entry of [snapshotMembers, summary]) register(entry, ctx, lost, copies);
  // A result's lost provenance withholds report-level text and its siblings too (a value it held may be echoed there).
  unread ||= prepared?.some((entry) => entry?.item.broken) === true;
  if (unread) for (const entry of prepared ?? []) if (entry) entry.item.broken = true;
  const out: Loose = unread || !isRecord(snapshotMembers) ? counts(members) : plain(snapshotMembers, counts(members));
  if (isRecord(summary)) out.summary = unread ? counts(summary) : plain(summary, counts(summary));
  else if ("summary" in source) out.summary = unread ? WITHHELD : field(() => sanitizeValue(summary, ctx));
  if (prepared) out.results = prepared.map((entry) => (entry ? emit(entry.item, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT, options.resanitize === true || entry.again, entry.wasCut) : WITHHELD));
  return out as T;
}

/** The options a reporter callback receives at the start of a run (the runner's RunOptions, duck-typed). */
interface StartOptions {
  environment?: unknown;
  redactHeaders?: unknown;
  overrides?: unknown;
  processEnv?: unknown;
  cookieJar?: unknown;
}

/**
 * Registers the credentials of a collection item's request template (duck-typed OpenCollection item): its URL,
 * query and path parameters, headers, body and auth. Used by the runner (before an item is named, skipped items
 * included) and by createReportBoundary.
 */
export function collectCollectionItem(registry: CredentialRegistry, item: unknown, resolve?: (text: string) => string): void {
  const source = isRecord(item) ? item : {};
  const template = isRecord(source.request) && isRecord(source.request.http) ? source.request.http : undefined;
  if (!template) return;
  // A {{variable}} placeholder left in the template names a variable, not a value: it is blanked before collection, so
  // the variable's name is never registered (the masked text the registry derives pieces from holds only literals).
  const blank = (text: string): string => (resolve ? resolve(text) : text).replace(/\{\{[^{}]{0,256}\}\}/g, " ");
  const resolved = safe(() => resolveStrings(template, blank), undefined);
  const http = isRecord(resolved) ? resolved : undefined;
  if (!http) return;
  const pairs = (list: unknown): Array<[string, string]> =>
    Array.isArray(list) ? list.filter(isRecord).map((entry): [string, string] => [String(entry.name), String(entry.value)]) : [];
  const params = isRecord(http.params) ? http.params : {};
  const query = pairs(params.query);
  const work = [
    () => registry.collectRequest({ url: http.url, headers: pairs(http.headers), body: isRecord(http.body) ? http.body.data : undefined }),
    () => query.length > 0 && registry.collectRequest({ url: `https://redaction.invalid/?${new URLSearchParams(query).toString()}` }),
    () => registry.collectNamed(Object.fromEntries(pairs(params.path))),
    // Auth values are credentials by role (a bearer token, a basic password, an API key), whatever they look like.
    () => {
      if (!isRecord(http.auth)) return;
      for (const key of ["token", "password", "key"]) registry.add(http.auth[key]);
      registry.collectRequest({ body: JSON.stringify(http.auth) });
    },
  ];
  for (const step of work) safe(step, undefined);
}

/** A copy of value with every string resolved (at most 16 levels and 10k nodes; deeper parts are dropped). */
function resolveStrings(value: unknown, resolve: (text: string) => string): unknown {
  let budget = 10_000;
  const copy = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return resolve(node);
    if (node === null || typeof node !== "object" || depth > 16 || (budget -= 1) < 0) return typeof node === "object" ? undefined : node;
    if (Array.isArray(node)) return node.slice(0, 10_000).map((entry) => copy(entry, depth + 1));
    return Object.fromEntries(Object.entries(node).map(([key, entry]) => [key, copy(entry, depth + 1)]));
  };
  return copy(value, 0);
}

/**
 * Resolves {{name}} from variables and {{process.env.NAME}} from processEnv as the runner's interpolation does; an
 * unresolved reference stays as written. Linear: each {{ is matched with the next }} once.
 */
function interpolator(variables: Record<string, string>, processEnv: Loose): (text: string) => string {
  return (template) => {
    let out = "";
    let cursor = 0;
    for (;;) {
      const start = template.indexOf("{{", cursor);
      const end = start < 0 ? -1 : template.indexOf("}}", start + 2);
      if (end < 0) return out + template.slice(cursor);
      const key = template.slice(start + 2, end).trim();
      const env = key.startsWith("process.env.") ? key.slice("process.env.".length) : undefined;
      const value = env === undefined ? (Object.hasOwn(variables, key) ? variables[key] : undefined) : Object.hasOwn(processEnv, env) ? processEnv[env] : undefined;
      out += template.slice(cursor, start) + (typeof value === "string" ? value : template.slice(start, end + 2));
      cursor = end + 2;
    }
  };
}

/** The string members of a record (variables), or none. */
function strings(values: unknown): Record<string, string> {
  return isRecord(values) ? Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
}

/**
 * Registers the request templates of every item of a collection, as written and resolved with the run's variables,
 * through folders (children, or items) at any depth; each node is visited once and the walk stops after 100k nodes,
 * so a cyclic or huge tree stays bounded.
 */
function collectCollectionItems(registry: CredentialRegistry, items: unknown, resolve: (text: string) => string): void {
  const pending: unknown[] = [items];
  const seen = new Set<unknown>();
  for (let budget = 100_000; pending.length > 0 && budget > 0; budget -= 1) {
    const node = pending.pop();
    if (node === null || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      safe(() => (node as unknown[]).slice(0, 100_000).forEach((item) => pending.push(item)), undefined);
      continue;
    }
    collectCollectionItem(registry, node);
    collectCollectionItem(registry, node, resolve);
    safe(() => pending.push((node as Loose).children, (node as Loose).items), undefined);
  }
}

/**
 * Registers the cookies a cookie jar (duck-typed: toJSON() lists { name, value }) holds, by the cookie rule: a
 * value whose cookie is a credential by name, or an opaque one (theme=dark is not registered).
 */
export function collectCookieJar(registry: CredentialRegistry, jar: unknown): void {
  const cookies = safe(() => (jar as { toJSON?: () => unknown }).toJSON?.(), undefined);
  if (!Array.isArray(cookies)) return;
  for (const cookie of cookies) {
    if (!isRecord(cookie)) continue;
    safe(() => {
      if (typeof cookie.value === "string" && (isCredentialCookie(String(cookie.name), new Set()) || isOpaqueValue(cookie.value))) registry.add(cookie.value);
      registry.collectRequest({ headers: { cookie: `${String(cookie.name)}=${String(cookie.value)}` } });
    }, undefined);
  }
}

/**
 * The reporting boundary of a reporter used on its own (LogFn, console): one registry per run, seeded at onStart
 * from every credential in the callback's arguments (the environment, inline or named in the collection, collection
 * variables, overrides, processEnv, the cookie jar, the configured redactHeaders) and from each item's request
 * before it is named, so every callback sanitizes what it receives whether or not the runner already did.
 */
export interface ReportBoundary {
  /** join: another run is open, so its registry is kept and this run's credentials are added to it. */
  start(collection: unknown, options: unknown, join?: boolean): { collection: string; environment: string };
  item(item: unknown): { name: string; path: string };
  /** incomplete: sanitized as with provenanceIncomplete (only validated outcomes stay). */
  result<T extends object>(result: T, incomplete?: boolean): T;
  report<T extends object>(report: T, incomplete?: boolean): T;
}

export function createReportBoundary(): ReportBoundary {
  let ctx = contextOf();
  let options: SanitizeOptions = { registry: ctx.registry };
  let resolve: (text: string) => string = (text) => text;
  const text = (value: unknown): string => {
    const sanitized = field(() => sanitizeValue(typeof value === "string" ? value : value === undefined ? "" : String(value), ctx));
    return typeof sanitized === "string" ? sanitized : WITHHELD;
  };
  const seed = (values: unknown): void => {
    if (isRecord(values)) safe(() => ctx.registry.collectNamed(values), undefined);
  };
  return {
    start(collection, raw, join = false) {
      const start = (isRecord(raw) ? raw : {}) as StartOptions;
      const headers = safe(() => (Array.isArray(start.redactHeaders) ? start.redactHeaders.filter((name): name is string => typeof name === "string") : []), []);
      // A joined run shares the open run's registry and adds its redactHeaders: no open run's configuration is dropped.
      if (join) (ctx.registry as { addNames?: (names: string[]) => void }).addNames?.(headers);
      options = { redactHeaders: [...(join ? (options.redactHeaders ?? []) : []), ...headers], registry: join ? ctx.registry : undefined };
      ctx = contextOf(options);
      options.registry = ctx.registry;
      const environment = start.environment;
      // A named environment is the collection's: its variables are the run's as much as an inline one's.
      const environments = isRecord(collection) && isRecord(collection.environments) ? collection.environments : {};
      const named = typeof environment === "string" ? safe(() => environments[environment], undefined) : environment;
      const variables = isRecord(named) ? named.variables : undefined;
      seed(variables);
      seed(isRecord(collection) ? collection.variables : undefined);
      seed(start.overrides);
      seed(start.processEnv);
      collectCookieJar(ctx.registry, start.cookieJar);
      // The runner's precedence: collection variables, then the environment's, then overrides.
      const context = safe(() => ({ ...strings(isRecord(collection) ? collection.variables : undefined), ...strings(variables), ...strings(start.overrides) }), {});
      resolve = interpolator(context, safe(() => ({ ...(isRecord(start.processEnv) ? start.processEnv : {}) }), {}));
      // Every item's request, as written and resolved, before the collection is named (a name may echo an item's credential).
      collectCollectionItems(ctx.registry, isRecord(collection) ? safe(() => collection.items, undefined) : undefined, resolve);
      const info = isRecord(collection) && isRecord(collection.info) ? collection.info : {};
      return { collection: text(info.name), environment: text(isRecord(environment) ? environment.name : environment) };
    },
    item(item) {
      const source = isRecord(item) ? item : {};
      collectCollectionItem(ctx.registry, item);
      collectCollectionItem(ctx.registry, item, resolve);
      return { name: text(source.name), path: text(source.path) };
    },
    result: (result, incomplete) => sanitizeRequestResult(result, incomplete ? { ...options, provenanceIncomplete: true } : options),
    report: (report, incomplete) => sanitizeRunReport(report, incomplete ? { ...options, provenanceIncomplete: true } : options),
  };
}
