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
  finalUrl,
  headerValue,
  redactBodyIn,
  redactHeaderMap,
  redactTextIn,
  safe,
  urlIn,
  walkJson,
  type Context,
  type RedactionOptions,
} from "./redact.js";

// ---------------------------------------------------------------------------

/** The longest prefix of text whose UTF-8 encoding fits in maxBytes, never splitting a character (a lone surrogate is 3 bytes, as Buffer.byteLength counts it). */
export function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    const pair = code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : pair ? 4 : 3;
    if (bytes > maxBytes) return text.slice(0, i);
    if (pair) i += 1;
  }
  return text;
}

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
  if (typeof value === "string") return redactTextIn(value, ctx);
  if (ctx.registry.has(value)) return REDACTED;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (typeof value === "bigint") return String(value);
  return value !== null && typeof value === "object" ? walkJson(value, ctx) : value;
}

const isRecord = (value: unknown): value is Loose => value !== null && typeof value === "object" && !Array.isArray(value);

/** A run result copied field by field before anything else reads it; broken is set when any part could not be read. */
interface Prepared {
  source: Loose;
  request?: Loose;
  response?: Loose;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  redirects?: Loose[];
  lists: Record<"warnings" | "attempts" | "assertions", unknown[] | undefined>;
  requestUrl?: string;
  broken: boolean;
}

/**
 * Copies a result and collects its credentials. Provenance is incomplete (broken) when a field cannot be read, or
 * when a response's header map is not an object, its redirects are not a list, or a hop's url or location is not text.
 */
function prepare(result: unknown, ctx: Context): Prepared {
  let broken = false;
  const read = (value: unknown): Loose | undefined => {
    if (value === null || typeof value !== "object") return undefined;
    const data: Loose = {};
    const keys = safe(() => Object.keys(value), undefined);
    if (!keys) broken = true;
    for (const key of keys ?? []) {
      if (!safe(() => ((data[key] = (value as Loose)[key]), true), false)) broken = true;
    }
    return data;
  };
  const list = (value: unknown): unknown[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const items = safe(() => Array.from(value as unknown[], (item) => (isRecord(item) ? (read(item) ?? {}) : item)), undefined);
    if (!items) broken = true;
    return items ?? [];
  };
  const headersOf = (value: unknown): Record<string, string> | undefined => {
    const record = read(value);
    if (!record) return undefined;
    const out: Record<string, string> = {};
    for (const [name, item] of Object.entries(record)) {
      const text = safe(() => String(item), undefined);
      if (text === undefined) broken = true;
      else out[name] = text;
    }
    return out;
  };
  const source = read(result) ?? {};
  const request = read(source.request);
  const response = read(source.response);
  const redirects = response && list(response.redirects)?.map((record) => read(record) ?? {});
  if (response && (!isRecord(response.headers) || (response.redirects !== undefined && !redirects))) broken = true;
  if (redirects?.some((hop) => typeof hop.url !== "string" || typeof hop.location !== "string")) broken = true;
  const prepared: Prepared = {
    source,
    request,
    response,
    requestHeaders: request && headersOf(request.headers),
    responseHeaders: response && headersOf(response.headers),
    redirects,
    lists: { warnings: list(source.warnings), attempts: list(source.attempts), assertions: list(source.assertions) },
    requestUrl: typeof request?.url === "string" ? request.url : typeof source.url === "string" ? source.url : undefined,
    broken: false,
  };
  const { requestHeaders, responseHeaders, requestUrl } = prepared;
  const collected = [
    () => typeof source.url === "string" && ctx.registry.collectRequest({ url: source.url }),
    () => request && ctx.registry.collectRequest({ ...request, headers: requestHeaders }),
    () => response && ctx.registry.collectResponse({ ...response, headers: responseHeaders, redirects, url: requestUrl }),
  ].every((work) => safe(() => (work(), true), false));
  prepared.broken = broken || !collected;
  return prepared;
}

const STATUSES = new Set(["passed", "failed", "skipped", "error"]);

/**
 * Builds the sanitized result as plain data: known fields by their rules, every other field by walkJson. When any
 * part of the result's credential provenance could not be read, every value derived from the exchange (bodies,
 * assertion names and expected/actual/error, error texts) is withheld.
 */
function emit(prepared: Prepared, ctx: Context, bodyLimit: number, resanitize = false): Loose {
  const { source, request, response, requestHeaders, responseHeaders, redirects, lists, requestUrl, broken } = prepared;
  const value = (item: unknown): unknown => field(() => sanitizeValue(item, ctx));
  const kept = (item: unknown, type: string): unknown => (typeof item === type ? item : value(item));
  const derived = (item: unknown): unknown => (broken && item !== undefined ? WITHHELD : value(item));
  const url = (item: unknown, base?: unknown): unknown =>
    typeof item === "string" ? field(() => urlIn(item, ctx, typeof base === "string" ? base : undefined)) : value(item);
  /** The fields of item not named in known, sanitized as JSON (credential members redacted, functions dropped). */
  const rest = (item: Loose, known: readonly string[]): Loose => {
    const extra: Loose = {};
    for (const [key, entry] of Object.entries(item)) if (!known.includes(key)) extra[key] = entry;
    const out = field(() => walkJson(extra, ctx));
    return isRecord(out) ? out : {};
  };
  const record = (item: unknown, build: (entry: Loose) => Loose): unknown => (isRecord(item) ? build(item) : value(item));
  const body = (item: unknown, headers: Record<string, string> | undefined, limit?: number): unknown => {
    if (item === undefined || broken) return item === undefined ? item : WITHHELD;
    if (typeof item !== "string") return value(item);
    if (resanitize) return field(() => ctx.registry.scrub(item));
    const contentType = headerValue(Object.entries(headers ?? {}), "content-type");
    return field(() => truncateUtf8(redactBodyIn(item, ctx, contentType), limit ?? Number.POSITIVE_INFINITY));
  };
  const out: Loose = rest(source, ["name", "path", "method", "url", "status", "statusCode", "duration", "error", "warnings", "attempts", "assertions", "request", "response"]);
  for (const key of ["name", "path", "method"]) if (key in source) out[key] = value(source[key]);
  if ("url" in source) out.url = url(source.url);
  if ("status" in source) out.status = STATUSES.has(source.status as string) ? source.status : value(source.status);
  for (const key of ["statusCode", "duration"]) if (key in source) out[key] = kept(source[key], "number");
  if ("error" in source) out.error = derived(source.error);
  if ("warnings" in source) out.warnings = lists.warnings ? lists.warnings.map(value) : value(source.warnings);
  if ("attempts" in source) {
    out.attempts = lists.attempts
      ? lists.attempts.map((item) =>
          record(item, (attempt) => ({
            ...rest(attempt, ["attempt", "statusCode", "duration", "error"]),
            ...Object.fromEntries(["attempt", "statusCode", "duration"].filter((key) => key in attempt).map((key) => [key, kept(attempt[key], "number")])),
            ...("error" in attempt ? { error: derived(attempt.error) } : {}),
          })),
        )
      : value(source.attempts);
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
      : value(source.assertions);
  }
  if (request) {
    out.request = {
      ...rest(request, ["method", "url", "headers", "body"]),
      ...("method" in request ? { method: value(request.method) } : {}),
      url: url(request.url),
      headers: field(() => redactHeaderMap(requestHeaders ?? {}, ctx, requestUrl)),
      ...(request.body === undefined ? {} : { body: body(request.body, requestHeaders) }),
    };
  } else if ("request" in source) out.request = value(source.request);
  if (response) {
    out.response = {
      ...rest(response, ["status", "headers", "body", "size", "redirects"]),
      ...Object.fromEntries(["status", "size"].filter((key) => key in response).map((key) => [key, kept(response[key], "number")])),
      // Under incomplete provenance every response header value is derived from the response: only names stay.
      headers: field(() =>
        broken
          ? Object.fromEntries(Object.keys(responseHeaders ?? {}).map((name) => [ctx.registry.scrub(name), WITHHELD]))
          : redactHeaderMap(responseHeaders ?? {}, ctx, finalUrl(requestUrl, redirects ?? [])),
      ),
      body: body(response.body, responseHeaders, bodyLimit),
      ...(redirects
        ? {
            redirects: redirects.map((hop) => ({
              ...rest(hop, ["status", "url", "location", "duration"]),
              ...Object.fromEntries(["status", "duration"].filter((key) => key in hop).map((key) => [key, kept(hop[key], "number")])),
              url: url(hop.url),
              location: url(hop.location, hop.url),
            })),
          }
        : "redirects" in response
          ? { redirects: value(response.redirects) }
          : {}),
    };
  } else if ("response" in source) out.response = value(source.response);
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
  return emit(prepared, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT, options.resanitize === true) as T;
}

/**
 * Sanitizes a run report: its collection and environment names and every result, after collecting the
 * credentials of all results, so a value one result reveals is scrubbed from every other (idempotent;
 * reporters may apply it to an already sanitized report).
 */
export function sanitizeRunReport<T extends object>(report: T, options: SanitizeOptions = {}): T {
  const ctx = contextOf(options);
  const source = (safe(() => ({ ...(report as Loose) }), undefined) ?? {}) as Loose;
  const results = safe(() => (Array.isArray(source.results) ? Array.from(source.results as unknown[]) : undefined), []);
  const prepared = results?.map((result) => prepare(result, ctx));
  const out: Loose = {};
  for (const [key, entry] of Object.entries(source)) {
    if (key === "results") continue;
    if (key === "summary" && isRecord(entry)) {
      out.summary = Object.fromEntries(Object.entries(entry).map(([name, count]) => [name, typeof count === "number" ? count : field(() => sanitizeValue(count, ctx))]));
    } else if (typeof entry === "number" || typeof entry === "boolean") out[key] = entry;
    else {
      const sanitized = field(() => sanitizeValue(entry, ctx));
      if (sanitized !== undefined) out[key] = sanitized;
    }
  }
  if (prepared) out.results = prepared.map((item) => emit(item, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT));
  return out as T;
}

/** The options a reporter callback receives at the start of a run (the runner's RunOptions, duck-typed). */
interface StartOptions {
  environment?: unknown;
  redactHeaders?: unknown;
  overrides?: unknown;
  processEnv?: unknown;
}

/**
 * The reporting boundary of a reporter used on its own (LogFn, console): one registry per run, seeded at onStart
 * from every credential in the callback's arguments (environment and collection variables, overrides, the
 * configured redactHeaders) and from each item's request before it is named, so every callback sanitizes what it
 * receives whether or not the runner already did.
 */
export interface ReportBoundary {
  start(collection: unknown, options: unknown): { collection: string; environment: string };
  item(item: unknown): { name: string; path: string };
  result<T extends object>(result: T): T;
  report<T extends object>(report: T): T;
}

export function createReportBoundary(): ReportBoundary {
  let ctx = contextOf();
  let options: SanitizeOptions = { registry: ctx.registry };
  const text = (value: unknown): string => {
    const sanitized = field(() => sanitizeValue(typeof value === "string" ? value : value === undefined ? "" : String(value), ctx));
    return typeof sanitized === "string" ? sanitized : WITHHELD;
  };
  const seed = (values: unknown): void => {
    if (isRecord(values)) safe(() => ctx.registry.collectNamed(values), undefined);
  };
  return {
    start(collection, raw) {
      const start = (isRecord(raw) ? raw : {}) as StartOptions;
      const headers = safe(() => (Array.isArray(start.redactHeaders) ? start.redactHeaders.filter((name): name is string => typeof name === "string") : []), []);
      options = { redactHeaders: headers };
      ctx = contextOf(options);
      options.registry = ctx.registry;
      const environment = start.environment;
      seed(isRecord(environment) ? environment.variables : undefined);
      seed(isRecord(collection) ? collection.variables : undefined);
      seed(start.overrides);
      seed(start.processEnv);
      const info = isRecord(collection) && isRecord(collection.info) ? collection.info : {};
      return { collection: text(info.name), environment: text(isRecord(environment) ? environment.name : environment) };
    },
    item(item) {
      const source = isRecord(item) ? item : {};
      const http = isRecord(source.request) && isRecord(source.request.http) ? source.request.http : undefined;
      if (http) {
        safe(() => {
          const headers = Array.isArray(http.headers)
            ? Object.fromEntries(http.headers.filter(isRecord).map((header) => [String(header.name), String(header.value)]))
            : undefined;
          ctx.registry.collectRequest({ url: http.url, headers, body: isRecord(http.body) ? http.body.data : undefined });
        }, undefined);
      }
      return { name: text(source.name), path: text(source.path) };
    },
    result: (result) => sanitizeRequestResult(result, options),
    report: (report) => sanitizeRunReport(report, options),
  };
}
