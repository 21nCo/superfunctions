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

/** The longest prefix of text whose UTF-8 encoding fits in maxBytes, never splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const pair = code >= 0xd800 && code <= 0xdbff && i + 1 < text.length;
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
}

type Loose = Record<string, unknown>;

function field<T>(work: () => T): T | string {
  return safe(work, WITHHELD);
}

function sanitizeValue(value: unknown, ctx: Context): unknown {
  if (typeof value === "string") return redactTextIn(value, ctx);
  if (ctx.registry.has(value)) return REDACTED;
  return value !== null && typeof value === "object" ? walkJson(value, ctx) : value;
}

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
    const items = safe(() => Array.from(value as unknown[]), undefined);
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
  const prepared: Prepared = {
    source,
    request,
    response,
    requestHeaders: request && headersOf(request.headers),
    responseHeaders: response && headersOf(response.headers),
    redirects: response && list(response.redirects)?.map((record) => read(record) ?? {}),
    lists: { warnings: list(source.warnings), attempts: list(source.attempts), assertions: list(source.assertions) },
    requestUrl: typeof request?.url === "string" ? request.url : typeof source.url === "string" ? source.url : undefined,
    broken: false,
  };
  const { requestHeaders, responseHeaders, redirects, requestUrl } = prepared;
  const collected = [
    () => typeof source.url === "string" && ctx.registry.collectRequest({ url: source.url }),
    () => request && ctx.registry.collectRequest({ ...request, headers: requestHeaders }),
    () => response && ctx.registry.collectResponse({ ...response, headers: responseHeaders, redirects, url: requestUrl }),
  ].every((work) => safe(() => (work(), true), false));
  prepared.broken = broken || !collected;
  return prepared;
}

/**
 * Builds the sanitized result. When any part of the result's credential provenance could not be read, every
 * value derived from the exchange (bodies, assertion expected/actual/error, error texts) is withheld.
 */
function emit(prepared: Prepared, ctx: Context, bodyLimit: number): Loose {
  const { source, request, response, requestHeaders, responseHeaders, redirects, lists, requestUrl, broken } = prepared;
  const text = (value: unknown): unknown => (typeof value === "string" ? field(() => redactTextIn(value, ctx)) : value);
  const derived = (value: unknown): unknown => (broken && value !== undefined ? WITHHELD : text(value));
  const url = (value: unknown, base?: unknown): unknown =>
    typeof value === "string" ? field(() => ctx.registry.scrub(urlIn(value, ctx.names, typeof base === "string" ? base : undefined))) : value;
  const record = (item: unknown, build: (value: Loose) => Loose): unknown => (item !== null && typeof item === "object" ? build(item as Loose) : item);
  const body = (value: unknown, headers: Record<string, string> | undefined, limit?: number): unknown => {
    if (typeof value !== "string") return value === undefined ? value : broken ? WITHHELD : field(() => sanitizeValue(value, ctx));
    const contentType = headerValue(Object.entries(headers ?? {}), "content-type");
    return broken ? WITHHELD : field(() => truncateUtf8(redactBodyIn(value, ctx, contentType), limit ?? Number.POSITIVE_INFINITY));
  };
  const out: Loose = { ...source };
  for (const key of ["name", "path", "method", "request", "response"]) if (key in source && typeof source[key] !== "object") out[key] = text(source[key]);
  if ("url" in source) out.url = url(source.url);
  if ("error" in source) out.error = derived(source.error);
  if (lists.warnings) out.warnings = lists.warnings.map(text);
  if (lists.attempts) out.attempts = lists.attempts.map((item) => record(item, (attempt) => ("error" in attempt ? { ...attempt, error: derived(attempt.error) } : attempt)));
  if (lists.assertions) {
    out.assertions = lists.assertions.map((item) =>
      record(item, (assertion) => {
        const next: Loose = { ...assertion, name: text(assertion.name) };
        for (const key of ["expected", "actual"] as const) {
          if (key in assertion) next[key] = broken ? WITHHELD : field(() => sanitizeValue(assertion[key], ctx));
        }
        if ("error" in assertion) next.error = derived(assertion.error);
        return next;
      }),
    );
  }
  if (request) {
    out.request = {
      ...request,
      ...("method" in request ? { method: text(request.method) } : {}),
      url: url(request.url),
      headers: field(() => redactHeaderMap(requestHeaders ?? {}, ctx, requestUrl)),
      ...(request.body === undefined ? {} : { body: body(request.body, requestHeaders) }),
    };
  }
  if (response) {
    out.response = {
      ...response,
      headers: field(() => redactHeaderMap(responseHeaders ?? {}, ctx, finalUrl(requestUrl, redirects ?? []))),
      body: body(response.body, responseHeaders, bodyLimit),
      ...(redirects ? { redirects: field(() => redirects.map((hop) => ({ ...hop, url: url(hop.url), location: url(hop.location, hop.url) }))) } : {}),
    };
  }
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
  return emit(prepared, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT) as T;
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
  const out: Loose = { ...source };
  for (const key of ["collectionName", "environment"]) {
    if (typeof source[key] === "string") out[key] = field(() => redactTextIn(source[key] as string, ctx));
  }
  if (prepared) out.results = prepared.map((item) => emit(item, ctx, options.bodyLimit ?? DEFAULT_BODY_LIMIT));
  return out as T;
}
