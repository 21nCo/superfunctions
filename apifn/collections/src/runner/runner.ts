import {
  collectCollectionItem,
  collectCookieJar,
  createCredentialRegistry,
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
  type ScriptRequestContext,
  type ScriptResponseContext,
} from "./script-sandbox.js";

const DEFAULT_TIMEOUT_MS = 30_000;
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
  timeoutMs: number
): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;

  return new Promise<T>((resolve, reject) => {
    timeout = setTimeout(() => {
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

const INCOMPLETE = "the response body and values derived from it are withheld from the report.";

/**
 * Copies what the report needs from a client response (read once) without letting a throwing or malformed field
 * reject the run or resend the request. When the header map is not an object, a header cannot be read, or the
 * redirects are not a list of hops with text url and location, the response's credential provenance is
 * incomplete (credentials they carried could not be collected for scrubbing), so the report withholds every
 * value derived from the response. Scripts get the raw header object, as on the base.
 */
function captureResponse(response: HttpClientResponse) {
  const warnings: string[] = [];
  const headers: Record<string, string> = {};
  let fields: Array<[string, string]> = [];
  let incomplete = false;
  let raw: unknown;
  try {
    raw = response.headers;
    if (raw === null || typeof raw !== "object") throw new Error("not an object");
    // Read through the API the map's shape supports (a record, a Headers object, [name, value] pairs). The fields
    // are kept one by one for collection; the display map joins repeats (Set-Cookie by a line break) with own properties.
    const map = readHeaderMap(raw);
    fields = map.headers;
    for (const [name, value] of map.headers) {
      const previous = Object.hasOwn(headers, name) ? headers[name] : undefined;
      const joined = previous === undefined ? value : `${previous}${name.toLowerCase() === "set-cookie" ? "\n" : ", "}${value}`;
      Object.defineProperty(headers, name, { value: joined, enumerable: true, writable: true, configurable: true });
    }
    if (!map.complete) throw new Error("unreadable");
  } catch {
    incomplete = true;
    warnings.push(`Response headers could not be read; ${INCOMPLETE}`);
  }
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
    warnings.push(`Response redirects could not be read; ${INCOMPLETE}`);
  }
  return {
    raw: raw as Record<string, string>,
    headers,
    fields,
    redirects,
    incomplete,
    warnings,
    size: readNumber(() => response.size),
    duration: readNumber(() => response.duration),
    responseTime: (() => {
      try {
        return response.duration;
      } catch {
        return undefined;
      }
    })(),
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
  }
): Promise<Finished> {
  const { scripts, registry, metadata } = options;
  const requestContext = options.isolateContext ? { ...options.context } : options.context;
  // The item's request is interpolated and its credentials registered before the reporter is told its name.
  let interpolated: ReturnType<typeof interpolateRequest> | undefined;
  let interpolationError: unknown;
  try {
    interpolated = interpolateRequest(entry.request, requestContext, options.processEnv);
  } catch (error) {
    interpolationError = error;
  }
  remember(() => collectCollectionItem(registry, entry.item));
  if (interpolated) remember(() => registry.collectRequest(interpolated!));
  options.reporter?.onRequestStart?.({ ...entry.item, name: metadata(entry.item.name), path: metadata(entry.item.path) });
  if (!interpolated) throw interpolationError;

  const mutableRequest: ScriptRequestContext = {
    method: interpolated.method,
    url: interpolated.url,
    headers: { ...interpolated.headers },
    body: interpolated.body,
  };
  const assertionResults: RequestResult["assertions"] = [];
  // Scripts may set variables, cookies and the request; the registry records them after every script, before any result is built.
  const collectState = (): void => {
    remember(() => registry.collectNamed(requestContext));
    remember(() => registry.collectRequest(snapshot()));
    remember(() => collectCookieJar(registry, options.cookieJar));
  };
  // Results leave the runner (reporters, the returned report) only through this boundary.
  const finish = (result: RequestResult, incomplete = false): Finished => {
    collectState();
    const sanitized = sanitizeResult(result, options.redactHeaders, registry, incomplete);
    options.reporter?.onRequestComplete?.(sanitized);
    return { incomplete, result: sanitized };
  };
  const snapshot = (): RequestResult["request"] => ({
    method: mutableRequest.method,
    url: mutableRequest.url,
    headers: { ...mutableRequest.headers },
    ...(mutableRequest.body === undefined ? {} : { body: mutableRequest.body }),
  });

  for (const script of scripts) {
    if (script.type !== "pre-request") {
      continue;
    }

    const preRequestResult = await executePreRequestScript({
      code: script.code,
      req: mutableRequest,
      env: requestContext,
      cookies: options.cookieJar,
    });
    collectState();

    if (preRequestResult.error) {
      return finish({
        name: entry.request.info.name,
        path: entry.item.path,
        method: mutableRequest.method,
        url: mutableRequest.url,
        status: "error",
        duration: 0,
        assertions: [],
        warnings: interpolated.warnings.length ? interpolated.warnings : undefined,
        error: preRequestResult.error.message,
        request: snapshot(),
      });
    }
  }

  const attempts: NonNullable<RequestResult["attempts"]> = [];
  let lastError: string | undefined;
  // The request as the runner sends it; scripts that run later cannot change what the report shows.
  const sent = snapshot();
  remember(() => registry.collectRequest(sent));
  // Sticky across attempts: a retried response whose provenance was incomplete taints the item's report.
  let incomplete = false;
  const responseWarnings: string[] = [];

  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    const attemptNumber = attempt + 1;
    const startedAt = Date.now();
    let sentHeaders: Record<string, string> | undefined;
    let response: HttpClientResponse;

    try {
      response = await withTimeout(
        options.httpClient.send({
          method: mutableRequest.method,
          url: mutableRequest.url,
          headers: mutableRequest.headers,
          body: mutableRequest.body,
          timeout: options.timeout,
          followRedirects: entry.request.settings?.followRedirects,
          maxRedirects: entry.request.settings?.maxRedirects,
          onSent: (hop) => {
            sentHeaders ??= { ...hop.headers };
            remember(() => registry.collectRequest(hop));
          },
          onReceived: (hop) => {
            // A head the client could not read taints the item's report, as an unreadable response does.
            if (hop?.incomplete === true) {
              incomplete = true;
              responseWarnings.push(`Response headers of a redirect hop could not be read; ${INCOMPLETE}`);
            }
            remember(() => registry.collectResponse(hop));
          },
        }),
        options.timeout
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
    remember(() => registry.collectResponse({ url: sent.url, headers: captured.fields, redirects: captured.redirects, body: resolved.body }));
    responseWarnings.push(...captured.warnings);
    if (resolved.incomplete) responseWarnings.push(`Response body could not be read; ${INCOMPLETE}`);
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
      return finish({ ...base, status: "error", duration: Date.now() - startedAt, error: resolved.error }, incomplete);
    }
    const statusCode = resolved.statusCode;
    const responseBody = resolved.body;
    if (statusCode >= 500 && attempt < options.retries) {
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
      // Scripts see the response as the client returned it (its own header object), as on the base.
      const responseForScripts: ScriptResponseContext = {
        status: statusCode,
        headers: captured.raw,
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
    return finish(result, incomplete);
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
    },
    incomplete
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
  remember(() => registry.collectNamed(context));
  remember(() => registry.collectNamed(processEnv));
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
  const skipAndReport = (index: number): void => {
    const skipped = skip(entries[index]);
    results[index] = skipped;
    reporter?.onRequestComplete?.(skipped.result);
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
    });
  const failed = (finished: Finished): boolean => finished.result.status === "failed" || finished.result.status === "error";

  if (options.parallel) {
    const concurrency = Math.max(1, options.concurrency ?? 4);
    let pointer = 0;

    async function worker(): Promise<void> {
      while (pointer < entries.length) {
        const index = pointer;
        pointer += 1;

        if (options.bail && bailTriggered) {
          continue;
        }

        const scripts = selected.get(entries[index]);
        if (!scripts) {
          skipAndReport(index);
          continue;
        }

        const finished = await run(entries[index], scripts, true);
        results[index] = finished;
        if (options.bail && failed(finished)) {
          bailTriggered = true;
        }
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } else {
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];

      if (options.bail && bailTriggered) {
        results[index] = skip(entry);
        continue;
      }

      const scripts = selected.get(entry);
      if (!scripts) {
        skipAndReport(index);
        continue;
      }

      const finished = await run(entry, scripts, false);
      results[index] = finished;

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
  // a later (or parallel) request revealed is scrubbed from every earlier result too.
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
