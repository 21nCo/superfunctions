import { spawn } from "node:child_process";
import { webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMcpFnServer, type McpFnServer } from "@mcpfn/core";
import { fromOpenAPI, httpExecutor, type FromOpenApiResult, type OpenApiDocumentFields, type OpenApiSkipCode } from "@mcpfn/core/openapi";
import type { ApifnMcpConfig } from "../config.js";
import { HEADER_NAME, McpUsageError, parseMcpArgv as parseRawMcpArgv, type McpArgs } from "./mcp-args.js";
import type { McpLoadRequest, McpLoadResult } from "./mcp-loader.js";

export interface McpCommandOptions {
  args: McpArgs;
  cwd?: string;
  /** Receives `--list` output (default: process.stdout). */
  writeStdout?: (text: string) => void;
  /** Receives errors, what `--http` reports as it starts, and everything the config and router modules print while they load. */
  writeStderr?: (text: string) => void;
  /** Leaves out what `--http` reports as it starts; errors are still written. */
  quiet?: boolean;
  /** Stops loading or a running server; the command then resolves with 0. */
  signal?: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
}

/** The settings a run uses after `mcp` config and flags are merged (flags win). */
interface McpSettings {
  baseUrl?: string;
  include?: string[];
  exclude?: string[];
  allowMutations: boolean;
  includeDeprecated: boolean;
  prefix?: string;
  headers: Map<string, [header: string, variable: string]>;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const HTTP_HOST = "127.0.0.1";
const HTTP_PATH = "/mcp";
/** The largest delay a Node timer accepts; a longer `setTimeout` fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
/** How long a stopped loader has to exit after SIGTERM before it gets SIGKILL. */
export const LOADER_KILL_GRACE_MS = 1_000;
/** This process's stderr broke (its reader closed it), so an error cannot be reported there either. */
class StderrClosedError extends McpUsageError {}

const PIPE_IDLE_MS = 500;
const PIPE_CAP_MS = 5_000;

/**
 * Writes `text` to process.stderr, ignoring a closed reader (EPIPE), which arrives as an event
 * after write() returns, for this text and for anything still queued before it.
 */
export function writeOwnStderr(text: string, written?: () => void): void {
  const ignore = () => {};
  process.stderr.on("error", ignore);
  process.stderr.write(text, () => {
    setImmediate(() => process.stderr.off("error", ignore));
    written?.();
  });
}

/** Resolves once process.stderr has nothing queued (or its reader is gone), or when `signal` aborts. */
export async function ownStderrDrained(signal: AbortSignal | undefined): Promise<void> {
  if (process.stderr.writableLength === 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      signal?.removeEventListener("abort", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    writeOwnStderr("", done);
  });
}

/** An error names the flag, never the value: it may be a credential passed by mistake. */
function parseInteger(value: string, flag: string, min: number, max: number): number {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new McpUsageError(`${flag} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

interface FlagNumbers {
  timeoutMs?: number;
  maxResponseBytes?: number;
  http?: number;
}

/** The numeric flags, checked before any user code loads. */
function parseFlagNumbers(args: McpArgs): FlagNumbers {
  return {
    timeoutMs: args.timeout !== undefined ? parseInteger(args.timeout, "--timeout", 1, MAX_TIMEOUT_MS) : undefined,
    maxResponseBytes:
      args.maxResponseBytes !== undefined
        ? parseInteger(args.maxResponseBytes, "--max-response-bytes", 1, Number.MAX_SAFE_INTEGER)
        : undefined,
    http: args.http !== undefined ? parseInteger(args.http, "--http", 0, 65_535) : undefined,
  };
}

export function parseMcpArgv(argv: string[]): McpArgs {
  const args = parseRawMcpArgv(argv);
  parseFlagNumbers(args);
  return args;
}

function resolveSettings(args: McpArgs, flags: FlagNumbers, mcp: ApifnMcpConfig): McpSettings {
  const headers = new Map<string, [string, string]>();
  for (const [header, variable] of Object.entries(mcp.headers ?? {})) headers.set(header.toLowerCase(), [header, variable]);
  for (const [header, variable] of args.headerEnv ?? []) headers.set(header.toLowerCase(), [header, variable]);
  return {
    baseUrl: args.baseUrl ?? mcp.baseUrl,
    include: args.include ?? mcp.include,
    exclude: args.exclude ?? mcp.exclude,
    allowMutations: args.allowMutations ?? mcp.allowMutations ?? false,
    includeDeprecated: args.includeDeprecated ?? mcp.includeDeprecated ?? false,
    prefix: args.prefix ?? mcp.prefix,
    headers,
    timeoutMs: flags.timeoutMs ?? mcp.timeout,
    maxResponseBytes: flags.maxResponseBytes ?? mcp.maxResponseBytes,
  };
}

/** The loader entry beside this module: built JavaScript, or the TypeScript source under a test runner. */
function loaderFile(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of ["mcp-loader.js", "mcp-loader.ts"]) {
    const file = path.join(dir, name);
    if (existsSync(file)) return file;
  }
  throw new Error(`apifn mcp: its loader is missing beside ${dir}`);
}

function loaderArgs(file: string): string[] {
  if (!file.endsWith(".ts")) return [file];
  // The TypeScript source (tests run the command from src): load it through jiti, as the config is.
  const jiti = pathToFileURL(createRequire(import.meta.url).resolve("jiti")).href;
  const source = `const m = await import(${JSON.stringify(jiti)}); ` +
    `await (m.createJiti ?? m.default.createJiti)(import.meta.url).import(${JSON.stringify(file)});`;
  return ["--input-type=module", "-e", source];
}

/**
 * Loads the config and the router (or spec) in a child process (see mcp-loader.ts) whose output
 * goes to `writeStderr`. Resolves with the document and the config's mcp block, or undefined when
 * `signal` stops it; throws a usage error naming what failed to load.
 */
async function loadInChild(
  request: McpLoadRequest,
  writeStderr: McpCommandOptions["writeStderr"],
  signal: AbortSignal | undefined
): Promise<{ doc: Record<string, unknown>; mcp: ApifnMcpConfig } | undefined> {
  if (signal?.aborted) return undefined;
  const child = spawn(process.execPath, loaderArgs(loaderFile()), {
    cwd: request.cwd,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    // Structured clone, not JSON: the loader sends only plain data (mcp-plain-data.ts), which it
    // reproduces exactly, `undefined` values included ({ keyAuth: undefined } must not become {}).
    serialization: "advanced",
  });
  // Stops the loader: its IPC channel closes (the loader exits on that), it gets SIGTERM, and
  // SIGKILL after a short grace, so a user module that ignores SIGTERM or never yields cannot
  // keep it (and so this command) running.
  let killTimer: NodeJS.Timeout | undefined;
  const terminate = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.connected) child.disconnect();
    child.kill("SIGTERM");
    killTimer ??= setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, LOADER_KILL_GRACE_MS);
    killTimer.unref();
  };
  child.once("exit", () => clearTimeout(killTimer));
  // An embedder's writeStderr that throws must not escape a pipe listener as an uncaught
  // exception: the first failure stops the loader and fails the load.
  let forwardError: unknown;
  let finalRead = false;
  // process.stderr reports a closed reader (EPIPE) as an event, after write() has returned.
  const onStderrError = (error: Error) => {
    forwardError ??= new StderrClosedError(error.message);
    terminate();
  };
  if (!writeStderr) process.stderr.on("error", onStderrError);
  const output = [child.stdout, child.stderr].filter((stream) => stream !== null);
  const resumeOutput = () => output.forEach((stream) => stream.resume());
  for (const stream of output) {
    if (writeStderr) stream.setEncoding("utf8");
    stream.on("data", (chunk: string | Buffer) => {
      reads += 1;
      if (forwardError !== undefined) return;
      try {
        if (typeof chunk === "string") writeStderr?.(chunk);
        else if (!process.stderr.write(chunk) && !finalRead) {
          output.forEach((pipe) => pipe.pause());
          process.stderr.off("drain", resumeOutput).once("drain", resumeOutput);
        }
      } catch (error) {
        forwardError = error ?? new Error("writeStderr failed");
        terminate();
      }
    });
  }
  // At the cap, let queued reads reach stderr even if it is backpressured, then release inherited pipes.
  let reads = 0;
  let pipeTimer: NodeJS.Timeout | undefined;
  const checkPipesAfterIdle = (deadline: number) => {
    const seen = reads;
    const timer = (pipeTimer = setTimeout(() => {
      setImmediate(() => {
        if (timer !== pipeTimer || output.every((stream) => stream.closed)) return;
        const busy = reads !== seen || output.some((stream) => !stream.closed && stream.isPaused());
        if (busy && !signal?.aborted && Date.now() < deadline && forwardError === undefined) checkPipesAfterIdle(deadline);
        else if (busy && !finalRead && !signal?.aborted && forwardError === undefined) {
          finalRead = true;
          resumeOutput();
          checkPipesAfterIdle(deadline);
        } else output.forEach((stream) => stream.destroy());
      });
    }, PIPE_IDLE_MS).unref());
  };
  // Stopped with the loader gone: read what its pipes still hold into process.stderr's queue, even
  // if that is blocked, for the binary's bounded drain (signals.ts) to deliver. Pipes a descendant
  // still holds are released after one idle period.
  let exited = false;
  const releaseIfStopped = () => {
    if (!exited || !signal?.aborted) return;
    finalRead = true;
    resumeOutput();
    clearTimeout(pipeTimer);
    checkPipesAfterIdle(0);
  };
  child.once("exit", () => {
    exited = true;
    checkPipesAfterIdle(Date.now() + PIPE_CAP_MS);
    releaseIfStopped();
  });
  for (const stream of output) {
    stream.once("close", () => {
      if (output.every((each) => each.closed)) clearTimeout(pipeTimer);
    });
  }
  signal?.addEventListener("abort", terminate, { once: true });
  signal?.addEventListener("abort", releaseIfStopped, { once: true });
  try {
    const { result, code, spawnError } = await new Promise<{ result?: McpLoadResult; code: number | null; spawnError?: Error }>(
      (resolve) => {
        let result: McpLoadResult | undefined;
        // Only the loader's tagged reply: a user module may send messages of its own while it loads.
        child.on("message", (message: unknown) => {
          if (result === undefined && isLoadResult(message)) result = message;
        });
        child.on("error", (error) => resolve({ code: null, spawnError: error }));
        // Done once the loader has exited and its output pipes have closed (the timer above
        // bounds that). Not "close": Node never emits it after this side disconnects the IPC
        // channel, as stopping the loader does.
        let exitCode: number | null | undefined;
        const finish = () => {
          if (exitCode !== undefined && output.every((stream) => stream.closed)) resolve({ result, code: exitCode });
        };
        child.once("exit", (code) => {
          exitCode = code;
          finish();
        });
        for (const stream of output) stream.once("close", finish);
        // A failed send means the loader already exited; "close" reports that.
        if (child.connected) child.send(request, () => {});
      }
    );
    if (signal?.aborted) return undefined;
    if (spawnError) throw new McpUsageError(`apifn mcp could not start its loader: ${spawnError.message}`);
    if (forwardError instanceof StderrClosedError) throw forwardError;
    if (forwardError !== undefined) {
      const reason = forwardError instanceof Error ? forwardError.message : String(forwardError);
      throw new McpUsageError(`apifn mcp could not forward the loader's output: ${reason}`);
    }
    if (result?.ok === true && result.doc && typeof result.doc === "object" && !Array.isArray(result.doc)) {
      return { doc: result.doc, mcp: result.mcp ?? {} };
    }
    if (result?.ok === false) throw new McpUsageError(String(result.error));
    throw new McpUsageError(`Loading the config and router stopped before it finished (exit code ${code ?? "none"})`);
  } finally {
    if (!writeStderr) writeOwnStderr("");
    process.stderr.off("drain", resumeOutput).off("error", onStderrError);
    signal?.removeEventListener("abort", releaseIfStopped);
    signal?.removeEventListener("abort", terminate);
    // Every path, a throw included, leaves no loader behind waiting on its IPC channel.
    terminate();
  }
}

function isLoadResult(message: unknown): message is McpLoadResult {
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { type?: unknown }).type === ("apifn-mcp-load-result" satisfies McpLoadResult["type"])
  );
}

/** `--base-url`, else the document's single `servers` entry with its variables' defaults. */
function resolveBaseUrl(doc: Record<string, unknown>, baseUrl: string | undefined): string {
  if (baseUrl !== undefined) return baseUrl;
  const servers = Array.isArray(doc.servers) ? doc.servers : [];
  if (servers.length !== 1) {
    throw new McpUsageError(
      servers.length === 0
        ? "The spec lists no servers; pass --base-url <url>."
        : `The spec lists ${servers.length} servers; pass --base-url <url> to choose one.`
    );
  }
  const server = servers[0] as { url?: unknown; variables?: Record<string, { default?: unknown }> };
  if (typeof server?.url !== "string") throw new McpUsageError("The spec's server has no url; pass --base-url <url>.");
  const url = server.url.replace(/\{([^{}]+)\}/g, (match, name: string) => {
    const value = server.variables?.[name]?.default;
    if (typeof value !== "string") throw new McpUsageError(`The spec's server variable '${printable(name)}' has no default; pass --base-url <url>.`);
    return value;
  });
  if (!/^https?:\/\//i.test(url)) {
    // Never the URL: it may carry a credential.
    throw new McpUsageError("The spec's server URL is not an absolute http(s) URL; pass --base-url <url>.");
  }
  return url;
}

/** What the executor accepts as a header value. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/**
 * Reads each header's value from its environment variable. An error names the variable only: a value
 * is a credential, and so may be text given as a header name by mistake. Names and values the
 * executor would refuse fail here, because its own errors repeat the name.
 */
function resolveHeaders(settings: McpSettings, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  // A null-prototype record keeps a header named `__proto__`; only the environment's own
  // variables count, so an unset `toString` is missing rather than Object.prototype.toString.
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [header, variable] of settings.headers.values()) {
    if (!HEADER_NAME.test(header)) throw new McpUsageError(`The header read from environment variable ${variable} has an invalid name`);
    const value = Object.hasOwn(env, variable) ? env[variable] : undefined;
    if (typeof value !== "string") throw new McpUsageError(`Environment variable ${variable} is not set`);
    if (!HEADER_VALUE.test(value)) {
      throw new McpUsageError(`Environment variable ${variable} must hold only printable ASCII characters to be sent as a header`);
    }
    headers[header] = value;
  }
  return headers;
}

/** Control, format (bidirectional and zero-width), line and paragraph separator characters, and lone surrogates. */
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/**
 * Text from the API description, for display only: each unprintable character becomes a visible
 * escape (`\x0a`, `\u202e`), so it can neither end its line nor drive or reorder the terminal.
 */
function printable(text: string): string {
  return text.replace(UNPRINTABLE, (char) => {
    const code = char.codePointAt(0)!;
    if (code <= 0xff) return `\\x${code.toString(16).padStart(2, "0")}`;
    return code <= 0xffff ? `\\u${code.toString(16).padStart(4, "0")}` : `\\u{${code.toString(16)}}`;
  });
}

function describeOperation(operation: { method?: string; path: string; operationId?: string }): string {
  return printable(`${operation.method ?? "*"} ${operation.path}${operation.operationId ? ` (${operation.operationId})` : ""}`);
}

/** The `apifn mcp` flag for the `fromOpenAPI` option a skip reason names. */
const FLAG_HINTS: Partial<Record<OpenApiSkipCode, string>> = {
  deprecated: "--include-deprecated",
  "mutation-not-allowed": "--allow-mutations, or --include <operationId>",
  "not-included": "--include",
  excluded: "--exclude",
};

/**
 * What to print for a skip whose own reason quotes a `$ref` or a dialect: either can be a signed
 * URL, so the reference itself is never shown.
 */
const FIXED_REASONS: Partial<Record<OpenApiSkipCode, string>> = {
  "external-ref": "a reference to another document is not supported",
  "unsupported-ref": "a reference in the operation or its path item is not a supported #/components reference",
  "unsupported-dialect": "a JSON Schema dialect the document names is not supported",
};

function formatSkipped(result: FromOpenApiResult<undefined>): string {
  if (result.skipped.length === 0) return "";
  const lines = result.skipped.map((entry) => {
    const hint = FLAG_HINTS[entry.code] ? ` (${FLAG_HINTS[entry.code]})` : "";
    return `  ${describeOperation(entry.operation)}: [${entry.code}] ${FIXED_REASONS[entry.code] ?? printable(entry.reason)}${hint}`;
  });
  return `Skipped operations (${result.skipped.length}):\n${lines.join("\n")}\n`;
}

function formatTools(result: FromOpenApiResult<undefined>): string {
  const rows = result.tools.map((tool) => ({
    name: printable(tool.name),
    operation: describeOperation(tool.operation),
    access: tool.annotations.readOnlyHint ? "read-only" : "mutating",
  }));
  // Not Math.max(...rows): a large document has more rows than a call takes arguments.
  const width = rows.reduce((max, row) => Math.max(max, row.name.length), 0);
  const opWidth = rows.reduce((max, row) => Math.max(max, row.operation.length), 0);
  const lines = rows.map(({ name, operation, access }) => {
    return `  ${name.padEnd(width)}  ${operation.padEnd(opWidth)}  ${access}`;
  });
  return `Tools (${result.tools.length}):\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/**
 * True when a request's Host header names this server: `127.0.0.1` or `localhost`, with its port
 * (which only port 80 may leave out). The dotted spelling `localhost.` is refused.
 */
export function isOwnHost(host: string | undefined, port: number): boolean {
  const name = (host ?? "").toLowerCase();
  return [HTTP_HOST, "localhost"].some((own) => name === `${own}:${port}` || (port === 80 && name === own));
}

/** Answers one request: 403 for a Host that is not this server's, 404 for a path other than /mcp. */
export async function forward(
  handler: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  port: number
): Promise<void> {
  // A page that rebinds its own DNS name to 127.0.0.1 still sends that name as the Host.
  // Exactly one Host: `req.headers` would keep the first of several.
  const hosts = req.headersDistinct.host ?? [];
  if (hosts.length !== 1 || !isOwnHost(hosts[0], port)) {
    res.writeHead(403).end();
    return;
  }
  // The request target as sent, never normalised: an absolute URL or a dot segment is another path.
  const target = req.url ?? "";
  if (target.split("?", 1)[0] !== HTTP_PATH) {
    res.writeHead(404).end();
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  // The handler reads a copy, so a body it refuses unread or cuts off is still drained from the
  // socket once the answer is sent; otherwise the connection's next request would never be read.
  const body = req.method !== "GET" && req.method !== "HEAD" ? req.pipe(new PassThrough()) : undefined;
  if (body) res.once("finish", () => req.unpipe(body).resume());
  const response = await handler(
    new Request(`http://${HTTP_HOST}:${port}${target}`, {
      method: req.method,
      headers,
      body: body ? (Readable.toWeb(body) as ReadableStream<Uint8Array>) : undefined,
      signal: controller.signal,
      duplex: "half",
    } as RequestInit & { duplex: "half" })
  );
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.writeHead(response.status);
  if (!response.body) {
    res.end();
    return;
  }
  res.flushHeaders();
  await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res);
}

/** Serves `server` at http://127.0.0.1:<port>/mcp until `signal` aborts; throws if it cannot listen. */
async function serveHttp(
  server: McpFnServer<undefined>,
  port: number,
  signal: AbortSignal | undefined,
  log: (text: string) => void
): Promise<void> {
  // @mcpfn/core's HTTP transport calls the global `crypto`, which Node 18 leaves out by default.
  if (typeof globalThis.crypto === "undefined") {
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true, enumerable: true, writable: true });
  }
  let boundPort = port;
  const handler = await server.createWebStandardHandler();
  if (signal?.aborted) return;
  const http = createServer((req, res) => {
    forward(handler, req, res, boundPort).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  // No header count limit: Node drops the headers past it, so a second Host could go unseen. Its
  // limit on their total size still applies.
  http.maxHeadersCount = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, HTTP_HOST, () => {
        http.off("error", reject);
        resolve();
      });
    }).catch((error: unknown) => {
      if (!signal?.aborted) throw error;
    });
    if (signal?.aborted) return;
    const address = http.address();
    if (typeof address === "object" && address) boundPort = address.port;
    log(`MCP server listening on http://${HTTP_HOST}:${boundPort}${HTTP_PATH}\n`);
    await new Promise<void>((resolve, reject) => {
      // A listener that fails later (no file descriptors left) ends the run, not the process.
      http.on("error", reject);
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  } finally {
    // Stop accepting before dropping the open connections, so none arrives in between.
    const closed = new Promise<void>((resolve) => http.close(() => resolve()));
    http.closeAllConnections();
    await closed;
    await server.close();
  }
}

/**
 * `apifn mcp`: serves the router's (or a spec's) operations as MCP tools that call the API at the
 * base URL with the operator's headers, over Streamable HTTP on 127.0.0.1 (`--http`), or prints
 * them and the operations it skips (`--list`).
 */
export async function runMcpCommand(options: McpCommandOptions): Promise<number> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const { args } = options;
  const writeStderr = options.writeStderr ?? ((text: string) => writeOwnStderr(text));
  const fail = (error: unknown) => {
    if (error instanceof StderrClosedError) return 2;
    try {
      // An error can quote the API description; its own line breaks stay.
      const message = error instanceof Error ? error.message : String(error);
      writeStderr(`${message.split("\n").map(printable).join("\n")}\n`);
    } catch {
      // A broken stderr sink still gets the exit code.
    }
    return 2;
  };
  let result: FromOpenApiResult<undefined>;
  let info: { name: string; version: string };
  let port: number | undefined;
  try {
    const flags = parseFlagNumbers(args);
    const loaded = await loadInChild(
      {
        cwd, configPath: args.configPath, routerPath: args.routerPath, specPath: args.specPath,
        modeFlag: args.list || flags.http !== undefined,
      },
      options.writeStderr,
      options.signal
    );
    if (!loaded) return 0;
    const { doc, mcp } = loaded;
    const settings = resolveSettings(args, flags, mcp);
    // A mode flag beats the config's mode, and list beats http when both come from the same place.
    const list = args.list || (flags.http === undefined && mcp.list === true);
    port = list ? undefined : (flags.http ?? mcp.http);
    const executor = httpExecutor({
      baseUrl: resolveBaseUrl(doc, settings.baseUrl),
      headers: resolveHeaders(settings, options.env ?? process.env),
      timeoutMs: settings.timeoutMs,
      maxResponseBytes: settings.maxResponseBytes,
    });
    result = fromOpenAPI(doc as OpenApiDocumentFields, {
      executor,
      include: settings.include,
      exclude: settings.exclude,
      allowMutations: settings.allowMutations,
      includeDeprecated: settings.includeDeprecated,
      prefix: settings.prefix,
    });
    const { title, version } = (doc.info ?? {}) as { title?: unknown; version?: unknown };
    info = {
      name: typeof title === "string" && title ? title : "apifn",
      version: typeof version === "string" && version ? version : "0.0.0",
    };
  } catch (error) {
    return fail(error);
  }

  if (port === undefined) {
    const table = formatTools(result) + formatSkipped(result);
    if (options.writeStdout) options.writeStdout(table);
    else process.stdout.write(table);
    return 0;
  }
  const log = (text: string) => {
    if (!options.quiet) writeStderr(text);
  };
  try {
    log(formatSkipped(result));
    await serveHttp(createMcpFnServer({ info, registry: result.registry }), port, options.signal, log);
    return 0;
  } catch (error) {
    return fail(error);
  }
}
