import { Console } from "node:console";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parse as parseYaml } from "yaml";
import { createMcpFnServer, type McpFnServer } from "@mcpfn/core";
import { fromOpenAPI, httpExecutor, type FromOpenApiResult, type OpenApiDocumentFields, type OpenApiSkipCode } from "@mcpfn/core/openapi";
import type { ApifnConfig } from "../config.js";
import { buildSpecFromRouter } from "./generate.js";
import { McpUsageError, type McpArgs } from "./mcp-args.js";

export interface McpCommandOptions {
  args: McpArgs;
  config: ApifnConfig;
  cwd?: string;
  /** Receives `--list` output. In stdio mode stdout carries only protocol messages. */
  writeStdout: (text: string) => void;
  writeStderr: (text: string) => void;
  quiet?: boolean;
  /** Stops a running server; the command then resolves with 0. */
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
  httpPort?: number;
}

const HTTP_PATH = "/mcp";
const HTTP_HOST = "127.0.0.1";
/** The largest delay a Node timer accepts; a longer `setTimeout` fires at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

function parseInteger(value: string, flag: string, min: number, max: number): number {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new McpUsageError(`${flag} must be an integer from ${min} to ${max}, got '${value}'`);
  }
  return parsed;
}

function resolveSettings(args: McpArgs, config: ApifnConfig): McpSettings {
  const mcp = config.mcp ?? {};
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
    timeoutMs: args.timeout !== undefined ? parseInteger(args.timeout, "--timeout", 1, MAX_TIMEOUT_MS) : mcp.timeout,
    maxResponseBytes:
      args.maxResponseBytes !== undefined
        ? parseInteger(args.maxResponseBytes, "--max-response-bytes", 1, Number.MAX_SAFE_INTEGER)
        : mcp.maxResponseBytes,
    httpPort: args.http !== undefined ? parseInteger(args.http, "--http", 0, 65535) : mcp.http,
  };
}

async function loadDocument(args: McpArgs, config: ApifnConfig, cwd: string): Promise<Record<string, unknown>> {
  const specPath = args.specPath ?? (args.routerPath === undefined ? config.mcp?.spec : undefined);
  if (specPath !== undefined) {
    const parsed: unknown = parseYaml(await readFile(path.resolve(cwd, specPath), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new McpUsageError(`${specPath} is not an OpenAPI document object`);
    }
    return parsed as Record<string, unknown>;
  }
  if (args.routerPath === undefined && config.router === undefined) {
    throw new McpUsageError("Pass [routerPath] or --spec <path>, or set router or mcp.spec in the config.");
  }
  const { doc } = await buildSpecFromRouter({ routerPath: args.routerPath, cwd, config });
  return doc as unknown as Record<string, unknown>;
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
    if (typeof value !== "string") throw new McpUsageError(`The spec's server variable '${name}' has no default; pass --base-url <url>.`);
    return value;
  });
  if (!/^https?:\/\//i.test(url)) {
    throw new McpUsageError(`The spec's server URL '${url}' is not an absolute http(s) URL; pass --base-url <url>.`);
  }
  return url;
}

/** Reads each header's value from its environment variable; an error names the variable, never a value. */
function resolveHeaders(settings: McpSettings, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  // A null-prototype record keeps a header named `__proto__`; only the environment's own
  // variables count, so an unset `toString` is missing rather than Object.prototype.toString.
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [header, variable] of settings.headers.values()) {
    const value = Object.hasOwn(env, variable) ? env[variable] : undefined;
    if (typeof value !== "string") throw new McpUsageError(`Environment variable ${variable} (for header ${header}) is not set`);
    headers[header] = value;
  }
  return headers;
}

function describeOperation(operation: { method?: string; path: string; operationId?: string }): string {
  return `${operation.method ?? "*"} ${operation.path}${operation.operationId ? ` (${operation.operationId})` : ""}`;
}

/** The `apifn mcp` flag for the `fromOpenAPI` option a skip reason names. */
const FLAG_HINTS: Partial<Record<OpenApiSkipCode, string>> = {
  deprecated: "--include-deprecated",
  "mutation-not-allowed": "--allow-mutations, or --include <operationId>",
  "not-included": "--include",
  excluded: "--exclude",
};

function formatSkipped(result: FromOpenApiResult<undefined>): string {
  if (result.skipped.length === 0) return "";
  const lines = result.skipped.map((entry) => {
    const hint = FLAG_HINTS[entry.code] ? ` (${FLAG_HINTS[entry.code]})` : "";
    return `  ${describeOperation(entry.operation)}: [${entry.code}] ${entry.reason}${hint}`;
  });
  return `Skipped operations (${result.skipped.length}):\n${lines.join("\n")}\n`;
}

function formatTools(result: FromOpenApiResult<undefined>): string {
  const width = Math.max(0, ...result.tools.map((tool) => tool.name.length));
  const opWidth = Math.max(0, ...result.tools.map((tool) => describeOperation(tool.operation).length));
  const lines = result.tools.map((tool) => {
    const access = tool.annotations.readOnlyHint ? "read-only" : "mutating";
    return `  ${tool.name.padEnd(width)}  ${describeOperation(tool.operation).padEnd(opWidth)}  ${access}`;
  });
  return `Tools (${result.tools.length}):\n${lines.join("\n")}${lines.length ? "\n" : ""}`;
}

/** Every console method; the stdout-bound ones (log, info, debug, dir, table, count, time...) matter. */
const CONSOLE_METHODS = [
  "log", "info", "debug", "dir", "dirxml", "table", "count", "countReset", "time", "timeEnd", "timeLog",
  "group", "groupCollapsed", "groupEnd", "trace", "warn", "error", "assert",
] as const;

let redirectDepth = 0;
let savedConsole: Record<string, unknown> | undefined;

/**
 * Sends all console output to stderr until the returned function is called: in stdio mode stdout
 * is the protocol channel, and `--list` prints only the table there. Covers the config and router
 * modules' import-time output. Overlapping redirects share one swap, restored when the last ends.
 */
export function redirectConsoleToStderr(): () => void {
  const target = console as unknown as Record<string, unknown>;
  if (redirectDepth === 0) {
    const stderrConsole = new Console({ stdout: process.stderr, stderr: process.stderr }) as unknown as Record<
      string,
      (...values: unknown[]) => void
    >;
    savedConsole = {};
    for (const method of CONSOLE_METHODS) {
      savedConsole[method] = target[method];
      target[method] = stderrConsole[method].bind(stderrConsole);
    }
  }
  redirectDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    redirectDepth -= 1;
    if (redirectDepth === 0 && savedConsole) {
      Object.assign(target, savedConsole);
      savedConsole = undefined;
    }
  };
}

/** Resolves on abort or when `stdin` ends or closes, removing every listener it added. */
function waitForShutdown(signal: AbortSignal | undefined, stdin?: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      signal?.removeEventListener("abort", done);
      stdin?.removeListener("end", done);
      stdin?.removeListener("close", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    stdin?.once("end", done);
    stdin?.once("close", done);
  });
}

async function serveStdio(server: McpFnServer<undefined>, signal: AbortSignal | undefined): Promise<void> {
  await server.serveStdio();
  await waitForShutdown(signal, process.stdin);
  await server.close();
}

/** The Host values that name this server: loopback with its port, or without it on port 80. */
export function ownHosts(port: number): Set<string> {
  const hosts = new Set([`${HTTP_HOST}:${port}`, `localhost:${port}`]);
  if (port === 80) {
    hosts.add(HTTP_HOST);
    hosts.add("localhost");
  }
  return hosts;
}

async function forward(
  handler: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  hosts: Set<string>
): Promise<void> {
  // Only this server's own loopback Host names, so a DNS-rebinding page cannot reach it.
  const host = (req.headers.host ?? "").toLowerCase();
  if (!hosts.has(host)) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url ?? "/", `http://${host}`);
  if (url.pathname !== HTTP_PATH) {
    res.writeHead(404).end();
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const response = await handler(
    new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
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

async function serveHttp(
  server: McpFnServer<undefined>,
  port: number,
  signal: AbortSignal | undefined,
  log: (text: string) => void
): Promise<void> {
  const handler = await server.createWebStandardHandler();
  let hosts = ownHosts(port);
  const http = createServer((req, res) => {
    forward(handler, req, res, hosts).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(port, HTTP_HOST, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  hosts = ownHosts(boundPort);
  log(`MCP server listening on http://${HTTP_HOST}:${boundPort}${HTTP_PATH}\n`);
  await waitForShutdown(signal);
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  await server.close();
}

/**
 * `apifn mcp`: serves the router's (or a spec's) operations as MCP tools that call the API at the
 * base URL with the operator's headers. Returns the exit code: 2 for a usage or setup error.
 */
export async function runMcpCommand(options: McpCommandOptions): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const { args, config } = options;
  const log = (text: string) => {
    if (!options.quiet) options.writeStderr(text);
  };
  let settings: McpSettings;
  try {
    settings = resolveSettings(args, config);
  } catch (error) {
    options.writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const restoreConsole = redirectConsoleToStderr();
  try {
    let result: FromOpenApiResult<undefined>;
    let info: { name: string; version: string };
    try {
      const doc = await loadDocument(args, config, cwd);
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
      const docInfo = (doc.info ?? {}) as { title?: unknown; version?: unknown };
      info = {
        name: typeof docInfo.title === "string" && docInfo.title ? docInfo.title : "apifn",
        version: typeof docInfo.version === "string" && docInfo.version ? docInfo.version : "0.0.0",
      };
    } catch (error) {
      options.writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }

    if (args.list) {
      options.writeStdout(formatTools(result) + formatSkipped(result));
      return 0;
    }
    log(formatSkipped(result));
    const server = createMcpFnServer({ info, registry: result.registry });
    if (settings.httpPort !== undefined) await serveHttp(server, settings.httpPort, options.signal, log);
    else await serveStdio(server, options.signal);
    return 0;
  } finally {
    restoreConsole();
  }
}
