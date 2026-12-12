import {
  collectCollectionItem,
  collectCookieJar,
  createCredentialRegistry,
  PROVENANCE_WARNINGS,
  readHeaderMap,
  redactText,
  sanitizeRequestResult,
  WITHHELD,
  type CredentialRegistry,
} from "@apifn/core";
import type {
  Collection,
  CollectionItem,
  CookieJar,
  Environment,
  HttpClient,
  HttpClientResponse,
  HttpRedirectRecord,
  OpenCollectionRequest,
  RequestResult,
  RunOptions,
  RunReporter,
  RunReport,
} from "../types.js";
import { buildRunReport } from "../report.js";
import { errorMessage } from "./assertions.js";
import { createCookieJar, createFetchHttpClient } from "./http-client.js";
import { interpolateVariables, resolveVariableContext } from "../variables.js";
import {
  executePreRequestScript,
  executeTestScript,
  type ScriptAssignment,
  type ScriptRequestContext,
  type ScriptResponseContext,
} from "./script-sandbox.js";

const DEFAULT_TIMEOUT_MS = 30_000;
/** The content types a script-assigned body is also read under (JSON is read whatever the type). */
const SCRIPT_BODY_READINGS = ["application/x-www-form-urlencoded", "text/plain"];
interface RequestEntry {
  item: CollectionItem;
  request: OpenCollectionRequest;
}

type RequestScripts = NonNullable<NonNullable<OpenCollectionRequest["runtime"]>["scripts"]>;

function sortItems(items: CollectionItem[]): CollectionItem[] {
  return [...items].sort((a, b) => {
    const aSeq = a.seq ?? Number.MAX_SAFE_INTEGER;
    const bSeq = b.seq ?? Number.MAX_SAFE_INTEGER;
    if (aSeq !== bSeq) {
      return aSeq - bSeq;
    }
    return a.name.localeCompare(b.name);
  });
}

function flattenRequestItems(items: CollectionItem[]): RequestEntry[] {
  const output: RequestEntry[] = [];

  function walk(nodes: CollectionItem[]): void {
    for (const node of sortItems(nodes)) {
      if (node.kind === "request" && node.request) {
        output.push({ item: node, request: node.request });
      }

      if (node.kind === "folder" && node.children) {
        walk(node.children);
      }
    }
  }

  walk(items);
  return output;
}

function getEnvironment(collection: Collection, env: string | Environment): Environment {
  if (typeof env !== "string") {
    return env;
  }

  const matched = collection.environments[env];
  if (!matched) {
    throw new Error(`Environment '${env}' not found`);
  }
  return matched;
}

function interpolateRequest(
  request: OpenCollectionRequest,
  context: Record<string, string>,
  processEnv: NodeJS.ProcessEnv
): {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  warnings: string[];
} {
  const warnings: string[] = [];

  const urlInterpolated = interpolateVariables(request.http.url, context, { processEnv });
  warnings.push(...urlInterpolated.warnings);

  const headers: Record<string, string> = {};
  for (const header of request.http.headers ?? []) {
    const interpolated = interpolateVariables(header.value, context, { processEnv });
    warnings.push(...interpolated.warnings);
    headers[header.name] = interpolated.value;
  }

  let body: string | undefined;
  if (request.http.body?.data !== undefined) {
    const bodyInterpolated = interpolateVariables(request.http.body.data, context, {
      processEnv,
    });
    warnings.push(...bodyInterpolated.warnings);
    body = bodyInterpolated.value;
  }

  let url = urlInterpolated.value;
  const queryParams = request.http.params?.query ?? [];
  if (queryParams.length > 0) {
    const parsedUrl = new URL(urlInterpolated.value);
    for (const query of queryParams) {
      if (query.enabled === false) {
        continue;
      }
      const interpolated = interpolateVariables(query.value, context, { processEnv });
      warnings.push(...interpolated.warnings);
      parsedUrl.searchParams.set(query.name, interpolated.value);
    }
    url = parsedUrl.toString();
  }

  return {
    method: request.http.method,
    url,
    headers,
    body,
    warnings,
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  controller?: AbortController
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;

  return new Promise<T>((resolve, reject) => {
    timeout = setTimeout(() => {
      // The send is cancelled, not left running: a later hop could add a credential after the report is built.
      controller?.abort();
      reject(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise
      .then((value) => resolve(value))
      .catch((error) => reject(error))
      .finally(() => {
        if (timeout) {
          clearTimeout(timeout);
        }
      });
  });
}

/** Runs work that only records report data; a failure there never changes the run. */
function remember(work: () => void): void {
  try {
    work();
  } catch {
    // The report is sanitized again at its boundary; a value that could not be recorded is redacted by the text rules.
  }
}

function readNumber(read: () => unknown): number | undefined {
  try {
    const value = read();
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The request scripts left in req, each field read at most once. With invoke false (collecting between scripts) no
 * getter is called and an accessor's field is left out; with invoke true (the one read the send uses) a getter is
 * called once. Either way an accessor, or a field the request inherits, marks the read incomplete (its value can
 * change on every read, so the run cannot know what a script or the send saw), and a throwing getter marks the read
 * failed, whatever it threw.
 */
function readRequest(
  req: ScriptRequestContext,
  invoke: boolean
): { request: RequestResult["request"]; incomplete: boolean; failed: boolean; error?: unknown } {
  let incomplete = false;
  // A failed read is its own flag: a script can throw undefined, null or any other value.
  let failed = false;
  let error: unknown;
  const fail = (thrown: unknown): undefined => {
    if (!failed) error = thrown;
    failed = true;
    return undefined;
  };
  const member = (target: object, name: string): unknown => {
    const descriptor = Reflect.getOwnPropertyDescriptor(target, name);
    if (descriptor && "value" in descriptor) return descriptor.value;
    if (!descriptor && !(name in target)) return undefined;
    incomplete = true;
    if (!invoke) return undefined;
    try {
      return Reflect.get(target, name);
    } catch (thrown) {
      return fail(thrown);
    }
  };
  // A descriptor read can still run script code (a Proxy's traps): what it throws is kept like a getter's.
  const safe = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch (thrown) {
      incomplete = true;
      return fail(thrown);
    }
  };
  const read = (name: string): unknown => safe(() => member(req, name));
  const method = read("method");
  const url = read("url");
  const body = read("body");
  const source = read("headers");
  const headers: Record<string, string> = {};
  if (source !== null && typeof source === "object") {
    for (const name of safe(() => Object.keys(source)) ?? []) {
      const value = safe(() => member(source, name));
      if (value !== undefined) Object.defineProperty(headers, name, { value, enumerable: true, writable: true, configurable: true });
    }
  } else if (source !== undefined) incomplete = true;
  return {
    request: { method: method as string, url: url as string, headers, ...(body === undefined ? {} : { body: body as string }) },
    incomplete,
    failed,
    error,
  };
}

/**
 * A plain header record (prototype Object or null) read once: each own property's value, or what its getter threw.
 * pairs is what the report collects; view is what scripts see, with the same prototype. Other shapes: undefined.
 */
function readOnce(raw: object): { pairs: Array<[string, unknown]>; view: Record<string, string>; threw: boolean } | undefined {
  const proto = Object.getPrototypeOf(raw) as object | null;
  if (Array.isArray(raw) || (proto !== Object.prototype && proto !== null)) return undefined;
  const view = Object.create(proto) as Record<string, string>;
  const pairs: Array<[string, unknown]> = [];
  let threw = false;
  for (const name of Object.keys(raw)) {
    try {
      const value = (raw as Record<string, unknown>)[name];
      Object.defineProperty(view, name, { value, enumerable: true, writable: true, configurable: true });
      pairs.push([name, value]);
    } catch (error) {
      threw = true;
      Object.defineProperty(view, name, { enumerable: true, configurable: true, get: () => { throw error; } });
    }
  }
  return { pairs, view, threw };
}

/**
 * Copies what the report needs from a client response (each field read once) without letting a throwing or
 * malformed field reject the run or resend the request. When the header map is not an object, a header cannot be
 * read, or the redirects are not a list of hops with text url and location, the response's credential provenance
 * is incomplete (credentials they carried could not be collected for scrubbing), so the report withholds every
 * value derived from the response. Scripts get the same snapshot the report uses (headers holds each header as it
 * was read once), so a header getter that changes between reads never shows a script a value the report missed.
 */
function captureResponse(response: HttpClientResponse) {
  const warnings: string[] = [];
  const headers: Record<string, string> = {};
  let fields: Array<[string, string]> = [];
  let incomplete = false;
  let forScripts: Record<string, string> | undefined;
  try {
    const raw: unknown = response.headers;
    if (raw === null || typeof raw !== "object") throw new Error("not an object");
    // A plain record is read once, property by property, into the view scripts get: a value as it was read, or a
    // getter that throws what the client's getter threw (a script that catches it keeps its base outcome).
    const record = readOnce(raw);
    forScripts = record?.view;
    // Read through the API the map's shape supports (a record, a Headers object, [name, value] pairs). The fields
    // are kept one by one for collection; the display map joins repeats (Set-Cookie by a line break) with own properties.
    const map = readHeaderMap(record ? record.pairs : raw);
    if (record?.threw) incomplete = true;
    fields = map.headers;
    for (const [name, value] of map.headers) {
      const previous = Object.hasOwn(headers, name) ? headers[name] : undefined;
      const joined = previous === undefined ? value : `${previous}${name.toLowerCase() === "set-cookie" ? "\n" : ", "}${value}`;
      Object.defineProperty(headers, name, { value: joined, enumerable: true, writable: true, configurable: true });
    }
    if (!map.complete || incomplete) throw new Error("unreadable");
  } catch {
    incomplete = true;
    warnings.push(PROVENANCE_WARNINGS.headers);
  }
  // A client that could not read the head says so (the fetch client reads it once and reports a failed read).
  let clientIncomplete: boolean;
  try {
    clientIncomplete = response.incomplete === true;
  } catch {
    clientIncomplete = true;
  }
  if (clientIncomplete && !incomplete) {
    incomplete = true;
    warnings.push(PROVENANCE_WARNINGS.headers);
  }
  // Any other shape: scripts get the display snapshot the report uses.
  forScripts ??= { ...headers };
  let redirects: HttpRedirectRecord[] | undefined;
  try {
    const list: unknown = response.redirects;
    if (list !== undefined && !Array.isArray(list)) throw new Error("not a list");
    // Each hop field is read once into a snapshot, and that snapshot is what is validated and stored.
    redirects = (list as HttpRedirectRecord[] | undefined)?.map((record) => {
      const hop = { status: record.status, url: record.url, location: record.location, duration: record.duration };
      if (typeof hop.url !== "string" || typeof hop.location !== "string") throw new Error("hop without url or location");
      return hop;
    });
  } catch {
    redirects = undefined;
    incomplete = true;
    warnings.push(PROVENANCE_WARNINGS.redirects);
  }
  let responseTime: unknown;
  try {
    responseTime = response.duration;
  } catch {
    responseTime = undefined;
  }
  return {
    headers,
    forScripts,
    fields,
    redirects,
    incomplete,
    warnings,
    size: readNumber(() => response.size),
    duration: typeof responseTime === "number" && Number.isFinite(responseTime) ? responseTime : undefined,
    responseTime,
  };
}

/**
 * Status and body of a resolved response, read once; an unreadable or invalid one is an error result, never a resend.
 * What a throwing body getter threw is never reported (it may echo the body): its provenance is incomplete instead.
 */
function readResolved(response: HttpClientResponse): { statusCode?: number; body?: string; error?: string; incomplete?: boolean } {
  let statusCode: unknown;
  try {
    statusCode = response.status;
  } catch {
    return { error: "HTTP client returned a response whose status could not be read" };
  }
  if (!Number.isInteger(statusCode) || (statusCode as number) < 100 || (statusCode as number) > 599) {
    return { error: "HTTP client returned an invalid status code" };
  }
  try {
    const body: unknown = response.body;
    if (typeof body !== "string") return { statusCode: statusCode as number, error: "HTTP client returned a response body that is not a string" };
    return { statusCode: statusCode as number, body };
  } catch {
    return { statusCode: statusCode as number, error: "HTTP client response body could not be read", incomplete: true };
  }
}

function withheldResult(result: RequestResult): RequestResult {
  return {
    name: WITHHELD,
    path: WITHHELD,
    method: WITHHELD,
    url: WITHHELD,
    status: result.status,
    statusCode: result.statusCode,
    duration: result.duration,
    assertions: [],
    error: "Report redaction failed; request details were withheld.",
    request: { method: WITHHELD, url: WITHHELD, headers: {} },
  };
}

/** Methods a streamed record names; any other method is spec text and shows as CUSTOM until the final report. */
const STREAMED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);
const STREAMED_WARNINGS = new Set<string>(Object.values(PROVENANCE_WARNINGS));
// A script may leave the method unset or not text: that is CUSTOM too, never a throw before the record is sent.
const streamedMethod = (method: unknown): string => (typeof method === "string" && STREAMED_METHODS.has(method.toUpperCase()) ? method.toUpperCase() : "CUSTOM");
const STREAMED_LABEL = `${WITHHELD} (in the final report)`;

/**
 * A sanitized result as streamed before the run's registry is complete: only fixed labels and outcomes no later
 * item can reveal (a standard method or CUSTOM, status, codes, durations, assertion pass/fail, the fixed provenance
 * warnings). A later response may name a value this item's name, path, URL, headers, body, custom method or an
 * interpolation warning carried, so those, the response's headers and body, assertion names and values and error
 * text are withheld (the final report and onComplete hold them).
 */
function streamedResult(result: RequestResult): RequestResult {
  const withheld = STREAMED_LABEL;
  const warnings = result.warnings?.filter((warning) => STREAMED_WARNINGS.has(warning));
  return {
    name: withheld,
    path: withheld,
    method: streamedMethod(result.method),
    // A URL field holds the bare marker, which every later URL pass keeps unchanged.
    url: WITHHELD,
    status: result.status,
    statusCode: result.statusCode,
    duration: result.duration,
    request: { method: streamedMethod(result.request.method), url: WITHHELD, headers: {} },
    response: result.response && { status: result.response.status, size: result.response.size, headers: {}, body: withheld },
    assertions: result.assertions.map(({ passed }) => ({ name: withheld, passed })),
    attempts: result.attempts?.map(({ attempt, statusCode, duration }) => ({ attempt, statusCode, duration })),
    warnings: warnings?.length ? warnings : undefined,
    error: result.error === undefined ? undefined : withheld,
  };
}

function sanitizeResult(result: RequestResult, redactHeaders: string[], registry: CredentialRegistry, provenanceIncomplete = false, resanitize = false): RequestResult {
  try {
    return sanitizeRequestResult(result, { redactHeaders, registry, provenanceIncomplete, resanitize });
  } catch {
    return withheldResult(result);
  }
}

/**
 * A finished request: its sanitized form (bodies capped, so a run keeps no uncapped body) and whether its
 * provenance is incomplete. The final report sanitizes it again with the registry as it stands at completion.
 */
interface Finished {
  incomplete: boolean;
  result: RequestResult;
}

async function executeRequest(
  entry: RequestEntry,
  options: {
    collection: Collection;
    context: Record<string, string>;
    processEnv: NodeJS.ProcessEnv;
    timeout: number;
    retries: number;
    httpClient: HttpClient;
    cookieJar?: CookieJar;
    redactHeaders: string[];
    registry: CredentialRegistry;
    metadata: (text: string) => string;
    reporter?: RunReporter;
    isolateContext?: boolean;
    scripts: RequestScripts;
    /** True once a parallel sibling's completion callback failed: no further attempt is sent. */
    stopped?: () => boolean;
  }
): Promise<Finished> {
  const { scripts, registry } = options;
  const requestContext = options.isolateContext ? { ...options.context } : options.context;
  // Sticky for the item: a collection that fails anywhere (a script's request, a sent hop, a received hop, any
  // attempt's response, retried or not) leaves credentials the run cannot scrub, so the item's report withholds
  // every value derived from the exchange.
  let incomplete = false;
  const provenanceWarnings = new Set<string>();
  const track = (work: () => void): void => {
    try {
      work();
    } catch {
      incomplete = true;
      provenanceWarnings.add(PROVENANCE_WARNINGS.collection);
    }
  };
  // The item's request is interpolated and its credentials registered before the reporter is told its name.
  let interpolated: ReturnType<typeof interpolateRequest> | undefined;
  let interpolationError: unknown;
  try {
    interpolated = interpolateRequest(entry.request, requestContext, options.processEnv);
  } catch (error) {
    interpolationError = error;
  }
  remember(() => collectCollectionItem(registry, entry.item));
  if (interpolated) track(() => registry.collectRequest(interpolated!));
  // A fixed record: the item's name, path and request are spec text a later response may reveal (onComplete names them).
  options.reporter?.onRequestStart?.({ kind: "request", name: STREAMED_LABEL, path: STREAMED_LABEL });
  if (!interpolated) throw interpolationError;

  const mutableRequest: ScriptRequestContext = {
    method: interpolated.method,
    url: interpolated.url,
    headers: { ...interpolated.headers },
    body: interpolated.body,
  };
  const assertionResults: RequestResult["assertions"] = [];
  // Scripts may set variables, cookies and the request; the registry records them after every script, before any result is built.
  const unobserved = (): void => {
    incomplete = true;
    provenanceWarnings.add(PROVENANCE_WARNINGS.collection);
  };
  // The request as scripts left it, read by descriptor: no getter runs for the report.
  const peek = (): RequestResult["request"] => {
    const read = readRequest(mutableRequest, false);
    if (read.incomplete) unobserved();
    return read.request;
  };
  const collectState = (): void => {
    remember(() => registry.collectNamed(requestContext));
    track(() => registry.collectRequest(peek()));
    remember(() => collectCookieJar(registry, options.cookieJar));
  };
  // A value a script assigns (a variable, the request URL, body or a header) is registered when it is assigned, so a
  // script that sets a credential, removes it and throws an error echoing it cannot detach it from the registry.
  const onAssign = (assignment: ScriptAssignment): void => {
    if (assignment.kind === "unobserved") unobserved();
    else if (assignment.kind === "variable") remember(() => registry.collectNamed(Object.fromEntries([[assignment.name, assignment.value]])));
    else if (assignment.kind === "response") track(() => registry.collectResponse(assignment.response));
    else {
      track(() => registry.collectRequest(assignment.request));
      // A body is collected under every reading the send could give it (form, JSON, text), whatever content type
      // the request has when it is assigned: a script may set the type after the body or remove both before the send.
      const body = assignment.request.body;
      if (typeof body === "string" && body !== "") {
        // These readings only add values (a guarded collection registers everything before it throws); the reading
        // the send uses is tracked with the request snapshot after the script.
        for (const type of SCRIPT_BODY_READINGS) remember(() => registry.collectRequest({ body, headers: { "content-type": type } }));
      }
    }
  };
  // Results leave the runner (reporters, the returned report) only through this boundary.
  const finish = (result: RequestResult): Finished => {
    collectState();
    const warnings = [...(result.warnings ?? []), ...[...provenanceWarnings].filter((item) => !result.warnings?.includes(item))];
    const sanitized = sanitizeResult({ ...result, warnings: warnings.length ? warnings : undefined }, options.redactHeaders, registry, incomplete);
    return { incomplete, result: sanitized };
  };

  for (const script of scripts) {
    if (script.type !== "pre-request") {
      continue;
    }

    const preRequestResult = await executePreRequestScript({
      code: script.code,
      req: mutableRequest,
      env: requestContext,
      cookies: options.cookieJar,
      onAssign,
    });
    collectState();

    if (preRequestResult.error) {
      const request = peek();
      return finish({
        name: entry.request.info.name,
        path: entry.item.path,
        method: request.method,
        url: request.url,
        status: "error",
        duration: 0,
        assertions: [],
        warnings: interpolated.warnings.length ? interpolated.warnings : undefined,
        error: preRequestResult.error.message,
        request,
      });
    }
  }

  const attempts: NonNullable<RequestResult["attempts"]> = [];
  let lastError: string | undefined;
  // The request as the runner sends it, read once (each getter called once): every attempt sends it and the report
  // collects it, and scripts that run later cannot change what the report shows.
  const read = readRequest(mutableRequest, true);
  if (read.incomplete) unobserved();
  const sent = read.request;
  track(() => registry.collectRequest(sent));
  const responseWarnings: string[] = [];

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    // A completion callback that threw stops the run: no send after it, first or retry (the run rethrows its error).
    if (options.stopped?.()) {
      lastError ??= "The run stopped before this request was sent.";
      break;
    }
    const attemptNumber = attempt + 1;
    const startedAt = Date.now();
    let sentHeaders: Record<string, string> | undefined;
    let response: HttpClientResponse;

    // One deadline for the attempt's whole redirect chain. Once it passes, the client is told to stop and any hop
    // it still reports is ignored: nothing that reaches the run after the attempt ended can feed the registry.
    const controller = new AbortController();
    const live = (): boolean => !controller.signal.aborted;
    try {
      // A getter that threw while the request was read fails each attempt, as a send that read it would.
      if (read.failed) throw read.error;
      response = await withTimeout(
        options.httpClient.send({
          method: sent.method,
          url: sent.url,
          headers: sent.headers,
          body: sent.body,
          timeout: options.timeout,
          followRedirects: entry.request.settings?.followRedirects,
          maxRedirects: entry.request.settings?.maxRedirects,
          signal: controller.signal,
          onSent: (hop) => {
            if (!live()) return;
            sentHeaders ??= { ...hop.headers };
            track(() => registry.collectRequest(hop));
          },
          onReceived: (hop) => {
            if (!live()) return;
            // A head the client could not read taints the item's report, as an unreadable response does.
            if (hop?.incomplete === true) {
              incomplete = true;
              responseWarnings.push(PROVENANCE_WARNINGS.hop);
            }
            track(() => registry.collectResponse(hop));
          },
        }),
        options.timeout,
        controller
      );
    } catch (error) {
      const message = errorMessage(error);
      lastError = message;
      attempts.push({
        attempt: attemptNumber,
        duration: Date.now() - startedAt,
        error: message,
      });
      continue;
    }

    // The response resolved: it is never resent, whatever its fields hold.
    const resolved = readResolved(response);
    const captured = captureResponse(response);
    incomplete ||= captured.incomplete || resolved.incomplete === true;
    attempts.push({
      attempt: attemptNumber,
      statusCode: resolved.statusCode,
      duration: captured.duration ?? Date.now() - startedAt,
    });
    track(() => registry.collectResponse({ url: sent.url, headers: captured.fields, redirects: captured.redirects, body: resolved.body }));
    responseWarnings.push(...captured.warnings);
    if (resolved.incomplete) responseWarnings.push(PROVENANCE_WARNINGS.body);
    const warnings = [...interpolated.warnings, ...responseWarnings];
    const base = {
      name: entry.request.info.name,
      path: entry.item.path,
      method: sent.method,
      url: sent.url,
      statusCode: resolved.statusCode,
      assertions: assertionResults,
      warnings: warnings.length ? warnings : undefined,
      attempts,
      request: { ...sent, headers: sentHeaders ?? sent.headers },
    };

    if (resolved.error !== undefined || resolved.statusCode === undefined || resolved.body === undefined) {
      return finish({ ...base, status: "error", duration: Date.now() - startedAt, error: resolved.error });
    }
    const statusCode = resolved.statusCode;
    const responseBody = resolved.body;
    if (statusCode >= 500 && attempt < options.retries && !options.stopped?.()) {
      continue;
    }

    let result: RequestResult;
    try {
      const parsedResponseBody = (() => {
        try {
          return JSON.parse(responseBody);
        } catch {
          return responseBody;
        }
      })();
      // Scripts see the snapshot the report uses: each header as it was read once.
      const responseForScripts: ScriptResponseContext = {
        status: statusCode,
        headers: captured.forScripts,
        body: parsedResponseBody,
        responseTime: captured.responseTime as number,
      };

      for (const script of scripts) {
        if (script.type !== "tests" && script.type !== "post-response") {
          continue;
        }

        const testResult = await executeTestScript({
          code: script.code,
          req: mutableRequest,
          res: responseForScripts,
          env: requestContext,
          cookies: options.cookieJar,
          assertionResults,
          onAssign,
        });
        collectState();

        if (testResult.error) {
          break;
        }
      }

      const hasFailedAssertions = assertionResults.some((assertion) => !assertion.passed);
      const hasExpectedStatus = statusMatchesExpected(statusCode, entry.request.settings?.expectedStatus);
      result = {
        ...base,
        status: !hasExpectedStatus || hasFailedAssertions ? "failed" : "passed",
        duration: Date.now() - startedAt,
        response: {
          status: statusCode,
          headers: captured.headers,
          body: responseBody,
          size: captured.size ?? responseBody.length,
          redirects: captured.redirects,
        },
      };
    } catch (error) {
      result = {
        ...base,
        status: "error",
        duration: Date.now() - startedAt,
        error: errorMessage(error),
      };
    }
    return finish(result);
  }

  return finish(
    {
      name: entry.request.info.name,
      path: entry.item.path,
      method: sent.method,
      url: sent.url,
      status: "error",
      duration: attempts[attempts.length - 1]?.duration ?? 0,
      assertions: assertionResults,
      warnings: interpolated.warnings.length + responseWarnings.length ? [...interpolated.warnings, ...responseWarnings] : undefined,
      attempts,
      error: lastError ?? "Request failed",
      request: sent,
    }
  );
}

function skippedResult(entry: RequestEntry): RequestResult {
  return {
    name: entry.request.info.name,
    path: entry.item.path,
    method: entry.request.http.method,
    url: entry.request.http.url,
    status: "skipped",
    duration: 0,
    assertions: [],
    request: {
      method: entry.request.http.method,
      url: entry.request.http.url,
      headers: {},
    },
  };
}

function patternMatches(value: string, pattern: string): boolean {
  if (pattern === value) {
    return true;
  }

  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function shouldRunEntry(entry: RequestEntry, options: Pick<RunOptions, "include" | "exclude">): boolean {
  const candidates = [
    entry.item.path,
    entry.item.name,
    entry.request.info.name,
    `${entry.request.http.method.toUpperCase()} ${entry.request.http.url}`,
  ];

  const included =
    !options.include ||
    options.include.length === 0 ||
    options.include.some((pattern) =>
      candidates.some((candidate) => patternMatches(candidate, pattern))
    );
  if (!included) {
    return false;
  }

  return !(options.exclude ?? []).some((pattern) =>
    candidates.some((candidate) => patternMatches(candidate, pattern))
  );
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusMatchesExpected(status: number, expected: number | number[] | undefined): boolean {
  if (expected === undefined) {
    return status < 400;
  }
  return Array.isArray(expected) ? expected.includes(status) : status === expected;
}

/** Results of runCollection reports, mapped to the collection item each one ran (correlation by identity, not by reported path). */
const resultItems = new WeakMap<object, CollectionItem>();

/** The collection item a result of a runCollection report ran, or undefined for any other object. */
export function resultItemOf(result: RequestResult): CollectionItem | undefined {
  return resultItems.get(result);
}

export async function runCollection(
  collection: Collection,
  options: RunOptions
): Promise<RunReport> {
  const startedAt = new Date();
  const environment = getEnvironment(collection, options.environment);
  const processEnv = options.processEnv ?? {};
  const collectionVariables =
    (collection as unknown as { variables?: Record<string, string> }).variables ?? {};
  const context = resolveVariableContext({
    overrides: options.overrides,
    environment: environment.variables,
    collection: collectionVariables,
  });

  const entries = flattenRequestItems(collection.items);
  const selected = new Map<RequestEntry, RequestScripts>();
  const includePaths = options.includePaths && new Set(options.includePaths);
  for (const entry of entries) {
    if (includePaths && !includePaths.has(entry.item.path)) continue;
    if (!shouldRunEntry(entry, options)) continue;
    const scripts = entry.request.runtime?.scripts ?? [];
    if (!Array.isArray(scripts)) {
      throw new Error(`Expected an array of collection scripts in '${entry.item.path}'.`);
    }
    if (scripts.length && options.allowScripts !== true) {
      throw new Error(
        `Collection scripts are disabled for '${entry.item.path}'. Set allowScripts to true only for trusted collections.`
      );
    }
    selected.set(entry, [...scripts]);
  }
  const reporter = options.reporter;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const retries = options.retries ?? 0;
  const cookieJar = options.cookieJar ?? createCookieJar();
  const httpClient = options.httpClient ?? createFetchHttpClient({ cookieJar });
  const redactList = [...(options.redactHeaders ?? [])];
  // One registry per run, seeded before the first reporter callback and the first send, so a credential is
  // scrubbed wherever it appears later, reporter metadata included.
  const registry = createCredentialRegistry(redactList);
  // Each source on its own: a collection variable the environment overrides is still the run's (a name may echo it).
  for (const source of [collectionVariables, environment.variables, options.overrides, context, processEnv]) {
    remember(() => registry.collectNamed(source as Record<string, unknown> | undefined));
  }
  remember(() => collectCookieJar(registry, cookieJar));
  // Every item's request (template and interpolated), selected or not, before the collection is named in onStart.
  for (const entry of entries) {
    remember(() => collectCollectionItem(registry, entry.item));
    remember(() => registry.collectRequest(interpolateRequest(entry.request, context, processEnv)));
  }
  const metadata = (text: string): string => {
    try {
      return redactText(String(text), { redactHeaders: redactList, registry });
    } catch {
      return WITHHELD;
    }
  };
  const environmentOption =
    typeof options.environment === "string" ? metadata(options.environment) : { ...options.environment, name: metadata(options.environment.name) };
  reporter?.onStart?.({ ...collection, info: { ...collection.info, name: metadata(collection.info.name) } }, { ...options, environment: environmentOption });

  // A skipped or bailed item is registered (template and interpolated request) before its name reaches a report.
  const skip = (entry: RequestEntry): Finished => {
    remember(() => collectCollectionItem(registry, entry.item));
    remember(() => registry.collectRequest(interpolateRequest(entry.request, context, processEnv)));
    return { incomplete: false, result: sanitizeResult(skippedResult(entry), redactList, registry) };
  };
  // onRequestComplete runs as each result is finished, before the next send, so a callback that throws stops the
  // run there (parallel workers send nothing more). A streamed record cannot be retracted, and a later request may
  // reveal a value this response echoed, so it carries only what the registry already covers (streamedResult); the
  // returned report and onComplete hold every detail, sanitized with the registry as it stands at completion.
  let failure: { error: unknown } | undefined;
  const stream = (index: number): void => {
    if (!reporter?.onRequestComplete) return;
    const { result, incomplete } = results[index]!;
    const copy = streamedResult(sanitizeResult(result, redactList, registry, incomplete, true));
    resultItems.set(copy, entries[index].item);
    reporter.onRequestComplete(copy);
  };
  const skipAndReport = (index: number): void => {
    results[index] = skip(entries[index]);
    stream(index);
  };

  const results: Array<Finished | undefined> = new Array(entries.length);
  let bailTriggered = false;
  const run = (entry: RequestEntry, scripts: RequestScripts, isolateContext: boolean): Promise<Finished> =>
    executeRequest(entry, {
      collection,
      context,
      processEnv,
      timeout: entry.request.settings?.timeout ?? timeout,
      retries,
      httpClient,
      cookieJar,
      redactHeaders: redactList,
      registry,
      metadata,
      reporter,
      isolateContext,
      scripts,
      stopped: () => failure !== undefined,
    });
  const failed = (finished: Finished): boolean => finished.result.status === "failed" || finished.result.status === "error";

  if (options.parallel) {
    const concurrency = Math.max(1, options.concurrency ?? 4);
    let pointer = 0;

    async function worker(): Promise<void> {
      while (pointer < entries.length && !failure) {
        const index = pointer;
        pointer += 1;

        if (options.bail && bailTriggered) {
          continue;
        }

        const scripts = selected.get(entries[index]);
        try {
          if (!scripts) {
            skipAndReport(index);
            continue;
          }
          const finished = await run(entries[index], scripts, true);
          results[index] = finished;
          if (options.bail && failed(finished)) {
            bailTriggered = true;
          }
          if (!failure) stream(index);
        } catch (error) {
          failure ??= { error };
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (failure) throw failure.error;
  } else {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];

      if (options.bail && bailTriggered) {
        skipAndReport(index);
        continue;
      }

      const scripts = selected.get(entry);
      if (!scripts) {
        skipAndReport(index);
        continue;
      }

      const finished = await run(entry, scripts, false);
      results[index] = finished;
      stream(index);

      if (options.bail && failed(finished)) {
        bailTriggered = true;
      }

      if (options.delay && index < entries.length - 1) {
        await sleep(options.delay);
      }
    }
  }

  for (let index = 0; index < entries.length; index += 1) {
    if (!results[index]) {
      skipAndReport(index);
    }
  }

  // Each sanitized result is sanitized again with the registry as it stands at completion (idempotent), so a value
  // a later (or parallel) request revealed is scrubbed from every earlier result in the report too.
  const reported = results.map((finished, index) => {
    const { result, incomplete } = finished!;
    const sanitized = sanitizeResult(result, redactList, registry, incomplete, true);
    resultItems.set(sanitized, entries[index].item);
    return sanitized;
  });
  const completedAt = new Date();
  const report = buildRunReport({
    collectionName: metadata(collection.info.name),
    environment: metadata(environment.name),
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    results: reported,
  });

  reporter?.onComplete?.(report);
  return report;
}
