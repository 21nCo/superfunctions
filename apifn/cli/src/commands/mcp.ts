import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Readable, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMcpFnServer, type McpFnServer } from "@mcpfn/core";
import { fromOpenAPI, httpExecutor, type FromOpenApiResult, type OpenApiDocumentFields, type OpenApiSkipCode } from "@mcpfn/core/openapi";
import type { ApifnMcpConfig } from "../config.js";
import { McpUsageError, type McpArgs } from "./mcp-args.js";
import type { McpLoadMode, McpLoadRequest, McpLoadResult } from "./mcp-loader.js";

export interface McpCommandOptions {
  args: McpArgs;
  cwd?: string;
  /** Receives `--list` output (default: process.stdout). */
  writeStdout?: (text: string) => void;
  /** Receives log lines and everything the config and router modules print while they load. */
  writeStderr: (text: string) => void;
  quiet?: boolean;
  /** Stops loading or a running server; the command then resolves with 0. */
  signal?: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
  /** The stdio protocol channel (default: process.stdin and process.stdout). */
  stdin?: Readable;
  stdout?: Writable;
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
/** How long a stopped loader has to exit after SIGTERM before it gets SIGKILL. */
export const LOADER_KILL_GRACE_MS = 1_000;
/**
 * After the loader exits, its output pipes normally reach end of file once everything it wrote has
 * been read. Only a process the user modules started can hold them open past that: they are then
 * released after they stay idle this long, and at the latest after the cap.
 */
const PIPE_IDLE_MS = 500;
const PIPE_CAP_MS = 5_000;

function parseInteger(value: string, flag: string, min: number, max: number): number {
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new McpUsageError(`${flag} must be an integer from ${min} to ${max}, got '${value}'`);
  }
  return parsed;
}

interface FlagNumbers {
  timeoutMs?: number;
  maxResponseBytes?: number;
  httpPort?: number;
}

/** The numeric flags, checked before any user code loads. */
function parseFlagNumbers(args: McpArgs): FlagNumbers {
  return {
    timeoutMs: args.timeout !== undefined ? parseInteger(args.timeout, "--timeout", 1, MAX_TIMEOUT_MS) : undefined,
    maxResponseBytes:
      args.maxResponseBytes !== undefined
        ? parseInteger(args.maxResponseBytes, "--max-response-bytes", 1, Number.MAX_SAFE_INTEGER)
        : undefined,
    httpPort: args.http !== undefined ? parseInteger(args.http, "--http", 0, 65535) : undefined,
  };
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
    httpPort: flags.httpPort ?? mcp.http,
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
  writeStderr: (text: string) => void,
  signal: AbortSignal | undefined,
  /**
   * The stdio owner: told once the config leaves stdio as the mode, and its `loadSignal` (aborted
   * once the client is gone) stops loading only then.
   */
  stdio?: Pick<StdioWatch, "loadSignal" | "confirm">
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
  const output = [child.stdout, child.stderr].filter((stream) => stream !== null);
  for (const stream of output) {
    stream.setEncoding("utf8");
    stream.on("data", (text: string) => {
      reads += 1;
      if (forwardError !== undefined) return;
      try {
        writeStderr(text);
      } catch (error) {
        forwardError = error ?? new Error("writeStderr failed");
        terminate();
      }
    });
  }
  // What the loader wrote before exiting is still arriving when it exits: wait for end of file on
  // both pipes, which comes once it has all been read. Only a process the user modules started can
  // hold a pipe open past that, so check after an idle interval and release the pipes when no
  // data arrived during it (or at the cap). The check runs in setImmediate, after the poll phase:
  // a timer can fire before the reads that piled up while this process was busy are delivered,
  // and releasing then would drop them.
  let reads = 0;
  let pipeTimer: NodeJS.Timeout | undefined;
  const checkPipesAfterIdle = (deadline: number) => {
    const seen = reads;
    pipeTimer = setTimeout(() => {
      setImmediate(() => {
        if (output.every((stream) => stream.closed)) return;
        if (reads !== seen && Date.now() < deadline) checkPipesAfterIdle(deadline);
        else output.forEach((stream) => stream.destroy());
      });
    }, PIPE_IDLE_MS).unref();
  };
  child.once("exit", () => checkPipesAfterIdle(Date.now() + PIPE_CAP_MS));
  for (const stream of output) {
    stream.once("close", () => {
      if (output.every((each) => each.closed)) clearTimeout(pipeTimer);
    });
  }
  signal?.addEventListener("abort", terminate, { once: true });
  // A config-selected --list or --http does not use the protocol streams, so wait for the
  // loader's report of the mode before acting on them.
  let servesStdio = false;
  const stdioGone = stdio?.loadSignal;
  const stopIfStdioGone = () => {
    if (servesStdio && stdioGone?.aborted) terminate();
  };
  stdioGone?.addEventListener("abort", stopIfStdioGone, { once: true });
  try {
    const { result, code, spawnError } = await new Promise<{ result?: McpLoadResult; code: number | null; spawnError?: Error }>(
      (resolve) => {
        let result: McpLoadResult | undefined;
        // Only the loader's tagged reply: a user module may send messages of its own while it loads.
        child.on("message", (message: unknown) => {
          if (result === undefined && isLoadResult(message)) result = message;
          if (isLoadMode(message)) {
            servesStdio = message.stdio === true;
            if (servesStdio) stdio?.confirm();
            stopIfStdioGone();
          }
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
    if (signal?.aborted || (servesStdio && stdioGone?.aborted)) return undefined;
    if (spawnError) throw new McpUsageError(`apifn mcp could not start its loader: ${spawnError.message}`);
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
    signal?.removeEventListener("abort", terminate);
    stdioGone?.removeEventListener("abort", stopIfStdioGone);
    // Every path, a throw included, leaves no loader behind waiting on its IPC channel.
    terminate();
  }
}

function isLoadMode(message: unknown): message is McpLoadMode {
  return Boolean(message) && typeof message === "object" && (message as { type?: unknown }).type === "apifn-mcp-load-mode";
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

type McpTransport = Parameters<McpFnServer<undefined>["connect"]>[0];
type JsonRpcMessage = Parameters<McpTransport["send"]>[0];

/** The longest stdio line the server buffers, as the MCP SDK's own stdio transport allows. */
export const MAX_STDIO_FRAME = 10 * 1024 * 1024;

/**
 * MCP's stdio framing: one JSON-RPC message per line, read from `input` and written to `output`.
 * A line longer than `maxFrame` characters is reported through `onerror` and dropped up to its
 * newline, so a client cannot grow the buffer without bound; the lines after it still count.
 * An output that fails, closes, finishes or is already gone at start, an input already errored, or
 * a stream failure the stdio owner saw before start (`earlier`), is reported through `onerror` and
 * closes the transport: every pending and later send rejects, and `closed` settles. What the owner
 * read before start is framed first, ahead of anything read later, with the same per-line rule.
 * Serving owns the input (as the MCP SDK's stdio transport takes its stdin): as its only "data" reader,
 * start resumes it whoever paused it; another reader (a pipe included) sets its pace. Close pauses it
 * again unless another "data" reader still reads it.
 * After the close the output keeps a no-op "error" listener, so a late write failure is never uncaught.
 */
export class LineTransport implements McpTransport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: McpTransport["onmessage"];
  /** Settles once the transport has closed: by `close()`, or because its output failed or closed. */
  readonly closed: Promise<void>;
  private buffer = "";
  /** True while the rest of an oversized line is being dropped. */
  private discarding = false;
  private isClosed = false;
  private markClosed!: () => void;
  /** Rejects each send still waiting for the output to drain. */
  private readonly pending = new Set<(error: Error) => void>();
  private readonly decoder = new StringDecoder("utf8");

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly maxFrame = MAX_STDIO_FRAME,
    /** The streams' owner before the transport took them over (while the config loaded). */
    private readonly earlier?: Pick<StdioWatch, "failure" | "take">
  ) {
    this.closed = new Promise((resolve) => (this.markClosed = resolve));
  }

  private oversized(): void {
    this.onerror?.(new Error(`A stdio message is longer than ${this.maxFrame} characters; it was dropped`));
  }

  private readonly onData = (chunk: Buffer | string) => {
    let text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (this.discarding) {
      const end = text.indexOf("\n");
      if (end === -1) return;
      this.discarding = false;
      text = text.slice(end + 1);
    }
    this.buffer += text;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      newline = this.buffer.indexOf("\n");
      if (line.length > this.maxFrame) {
        this.oversized();
        continue;
      }
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        continue;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        this.onerror?.(new Error("A stdio line is not a JSON-RPC message object"));
        continue;
      }
      this.onmessage?.(message as JsonRpcMessage);
    }
    // A trailing CR may be the first half of a CRLF split across chunks: it is not counted, as the
    // complete-line check above does not count it, so where a chunk ends cannot decide the limit.
    const pendingLength = this.buffer.endsWith("\r") ? this.buffer.length - 1 : this.buffer.length;
    if (pendingLength > this.maxFrame) {
      this.oversized();
      this.buffer = "";
      this.discarding = true;
    }
  };

  /** An input error is terminal like an output failure: an errored input delivers nothing more. */
  private readonly onInputError = (error: Error) => this.fail(error);

  /**
   * The streams' terminal state, whenever it is seen (before start, on an event, or by a send):
   * an input error, or the output erroring, closing or finishing. Report it once through
   * `onerror` and close the transport.
   */
  private fail(error: Error): void {
    if (this.isClosed) return;
    this.onerror?.(error);
    void this.close();
  }

  private readonly onOutputError = (error: Error) => this.fail(error);

  /** "close", or "finish" (an output ended without autoDestroy emits only that). */
  private readonly onOutputEnd = () => this.fail(new Error("The stdio output closed"));

  /** True once the output can take no more writes: destroyed, ended, finished or errored. */
  private outputGone(): boolean {
    const { output } = this;
    return output.destroyed || output.writableEnded || output.writableFinished || Boolean(output.errored);
  }

  async start(): Promise<void> {
    const buffered = this.earlier?.take() ?? [];
    // Readable resumes an input on a "data" listener unless it was paused.
    this.input.on("data", this.onData);
    this.input.on("error", this.onInputError);
    this.output.on("error", this.onOutputError);
    this.output.on("close", this.onOutputEnd);
    this.output.on("finish", this.onOutputEnd);
    // An output that went away before serving started (while the config loaded, say) emits nothing more.
    const earlier = this.earlier?.failure();
    if (earlier) this.fail(earlier);
    else if (this.outputGone()) this.fail(this.output.errored ?? new Error("The stdio output closed before serving started"));
    else if (this.input.errored) this.fail(this.input.errored);
    // No data event can come between these: the owner's chunks are framed before any later one.
    for (const chunk of buffered) if (!this.isClosed) this.onData(chunk);
    if (!this.isClosed && this.input.listenerCount("data") === 1) this.input.resume();
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.isClosed && this.outputGone()) this.fail(this.output.errored ?? new Error("The stdio output closed"));
    if (this.isClosed) throw new Error("The stdio transport is closed");
    let written: boolean;
    try {
      // A write the output fails later (EPIPE) reports through its callback as well as "error".
      written = this.output.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) this.fail(error);
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.fail(failure);
      throw failure;
    }
    if (written) return;
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error) => {
        this.output.off("drain", onDrain);
        this.pending.delete(settle);
        if (error) reject(error);
        else resolve();
      };
      const onDrain = () => settle();
      this.output.on("drain", onDrain);
      this.pending.add(settle);
    });
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.input.off("data", this.onData);
    releaseErrors(this.input, this.onInputError);
    this.output.off("error", this.onOutputError);
    this.output.off("close", this.onOutputEnd);
    this.output.off("finish", this.onOutputEnd);
    // A write accepted before the close may still fail (EPIPE): never as an uncaught stream error.
    if (!this.output.listeners("error").includes(ignoreOutputError)) this.output.on("error", ignoreOutputError);
    if (this.input.listenerCount("data") === 0) this.input.pause();
    this.buffer = "";
    this.discarding = false;
    for (const settle of [...this.pending]) settle(new Error("The stdio transport closed before the message was written"));
    this.markClosed();
    this.onclose?.();
  }
}

/** The error sink a closed {@link LineTransport} leaves on its output. */
function ignoreOutputError(): void {}

/**
 * Removes `listener` from the stream's "error" listeners. A destroyed or errored stream that has not
 * yet emitted "error" or "close" (it does so on a later tick, or when an asynchronous _destroy
 * calls back) keeps a sink that takes that error and goes at the first "error" or "close", so it
 * is never uncaught; a healthy stream is left with its listener count as it was.
 */
function releaseErrors(stream: Readable | Writable, listener: (error: Error) => void): void {
  stream.off("error", listener);
  type DestroyState = { errorEmitted?: boolean; closeEmitted?: boolean; closed?: boolean } | undefined;
  const state = ((stream as { _readableState?: DestroyState })._readableState ??
    (stream as { _writableState?: DestroyState })._writableState) as DestroyState;
  // Nothing more can be emitted once the error or close was, or a destroy finished with no error.
  const settled = () => Boolean(state?.errorEmitted || state?.closeEmitted || (state?.closed && !stream.errored));
  // Destroyed, or errored without autoDestroy (its error comes on a later tick, not destroyed).
  if ((!stream.destroyed && !stream.errored) || settled()) return;
  // A stream with emitClose:false emits nothing after a clean destroy: the sink goes once it settles.
  const timer = setInterval(() => settled() && release(), 10).unref();
  const release = () => {
    clearInterval(timer);
    stream.off("error", release);
    stream.off("close", release);
  };
  stream.on("error", release);
  stream.on("close", release);
}

/**
 * Resolves on abort or when `stdin` ends or closes (at once if it already has), removing every
 * listener it added on whichever path wins.
 */
export function waitForShutdown(signal: AbortSignal | undefined, stdin?: Readable): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted || stdin?.readableEnded || stdin?.destroyed || stdin?.closed) return resolve();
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

async function serveStdio(
  server: McpFnServer<undefined>,
  stdin: Readable,
  stdout: Writable,
  signal: AbortSignal | undefined,
  watch: StdioWatch | undefined
): Promise<void> {
  const transport = new LineTransport(stdin, stdout, MAX_STDIO_FRAME, watch);
  // The server also stops when its output fails or closes (a client gone: EPIPE).
  const stopped = new AbortController();
  void transport.closed.then(() => stopped.abort());
  try {
    await server.connect(transport);
  } finally {
    // The transport owns the streams now (it took any earlier failure over in start()).
    watch?.stop();
  }
  try {
    // An input that ended or closed while the config loaded (recorded by the watch) ends serving too.
    const signals = [signal, stopped.signal, watch?.signal].filter((each) => each !== undefined);
    await waitForShutdown(AbortSignal.any(signals), stdin);
  } finally {
    await server.close();
    await transport.close();
  }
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

/**
 * True when a request's Host header names this server (case-insensitive). The fully qualified
 * spelling with a trailing dot (`localhost.:8080`) is refused, as mcpFn's Origin check refuses it,
 * so Host and Origin agree on which names reach the server.
 */
export function isOwnHost(host: string | undefined, port: number): boolean {
  return ownHosts(port).has((host ?? "").toLowerCase());
}

async function forward(
  handler: (request: Request) => Promise<Response>,
  req: IncomingMessage,
  res: ServerResponse,
  port: number
): Promise<void> {
  // Only this server's own loopback Host names, so a DNS-rebinding page cannot reach it.
  if (!isOwnHost(req.headers.host, port)) {
    res.writeHead(403).end();
    return;
  }
  const url = new URL(req.url ?? "/", `http://${HTTP_HOST}:${port}`);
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
  let boundPort = port;
  const http = createServer((req, res) => {
    forward(handler, req, res, boundPort).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(port, HTTP_HOST, () => {
        http.off("error", reject);
        resolve();
      });
    });
    const address = http.address();
    if (typeof address === "object" && address) boundPort = address.port;
    log(`MCP server listening on http://${HTTP_HOST}:${boundPort}${HTTP_PATH}\n`);
    await waitForShutdown(signal);
  } finally {
    // Every exit path, a failed listen or a throwing log included, closes the listener and server.
    http.closeAllConnections();
    if (http.listening) await new Promise<void>((resolve) => http.close(() => resolve()));
    await server.close();
  }
}

/**
 * `apifn mcp`: serves the router's (or a spec's) operations as MCP tools that call the API at the
 * base URL with the operator's headers. Returns the exit code: 2 for a usage or setup error.
 */
export async function runMcpCommand(options: McpCommandOptions): Promise<number> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const { args } = options;
  const log = (text: string) => {
    if (!options.quiet) options.writeStderr(text);
  };
  const fail = (error: unknown) => {
    try {
      options.writeStderr(`${error instanceof Error ? error.message : String(error)}\n`);
    } catch {
      // A broken stderr sink still gets the exit code.
    }
    return 2;
  };
  let flags: FlagNumbers;
  try {
    flags = parseFlagNumbers(args);
  } catch (error) {
    return fail(error);
  }
  // Unless the flags already choose --list or --http, stdio may be served on: watch its streams
  // from now on (reading the input only once the loader confirms stdio), so a failure while the
  // config loads is never an uncaught "error".
  const protocolOutput = options.stdout ?? process.stdout;
  const watch = args.list || args.http !== undefined ? undefined : watchStdio(options.stdin ?? process.stdin, protocolOutput);
  try {
    return await loadAndServe(cwd, args, flags, options, protocolOutput, watch, log, fail);
  } finally {
    // The one owner of the watcher: every path, an abort or a load failure included, removes it
    // (serveStdio may already have stopped it once its transport took the streams over).
    watch?.stop();
  }
}

async function loadAndServe(
  cwd: string,
  args: McpArgs,
  flags: FlagNumbers,
  options: McpCommandOptions,
  protocolOutput: Writable,
  watch: StdioWatch | undefined,
  log: (text: string) => void,
  fail: (error: unknown) => number
): Promise<number> {
  let result: FromOpenApiResult<undefined>;
  let info: { name: string; version: string };
  let settings: McpSettings;
  let list: boolean;
  try {
    const loaded = await loadInChild(
      { cwd, configPath: args.configPath, routerPath: args.routerPath, specPath: args.specPath },
      options.writeStderr,
      options.signal,
      // A stream failure, or an input that ended (after a grace), stops loading too when stdio is the mode.
      watch
    );
    if (!loaded) {
      if (options.signal?.aborted) return 0;
      const conflict = watch?.conflict();
      if (conflict) throw new McpUsageError(conflict);
      // Setup was never checked: an ended input that stopped loading is not a silent success.
      const stopped = watch?.graceExpired();
      if (stopped) throw new McpUsageError(`${stopped}, which had not finished ${STDIN_EOF_LOAD_GRACE_MS} ms later: loading stopped`);
      return 0;
    }
    const { doc, mcp } = loaded;
    settings = resolveSettings(args, flags, mcp);
    list = args.list || mcp.list === true;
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
    return fail(error);
  }

  if (list) {
    watch?.stop();
    const table = formatTools(result) + formatSkipped(result);
    if (options.writeStdout) options.writeStdout(table);
    else process.stdout.write(table);
    return 0;
  }
  // Logged before the stdio owner's last check: a reader the log callback adds is still a conflict.
  log(formatSkipped(result));
  if (settings.httpPort !== undefined) watch?.stop();
  // The input ended or a stream failed while loading (setup was still checked): no client to serve.
  else if (watch?.signal.aborted) {
    const conflict = watch.conflict();
    return conflict ? fail(new McpUsageError(conflict)) : 0;
  }
  const server = createMcpFnServer({ info, registry: result.registry });
  if (settings.httpPort !== undefined) await serveHttp(server, settings.httpPort, options.signal, log);
  else await serveStdio(server, options.stdin ?? process.stdin, protocolOutput, options.signal, watch);
  // A reader added while the transport took the input over ended serving: refused like any other.
  const conflict = watch?.conflict();
  return conflict ? fail(new McpUsageError(conflict)) : 0;
}

interface StdioWatch {
  readonly failure: () => Error | undefined;
  /** Aborts at the first failure, or once the input ends or closes: serving stops. */
  readonly signal: AbortSignal;
  /**
   * Aborts at the first failure, or STDIN_EOF_LOAD_GRACE_MS after the input ended and stdio was
   * confirmed as the mode (whichever came later): loading stops.
   */
  readonly loadSignal: AbortSignal;
  /** Why loading was stopped by that grace (no stream failed), if it was. */
  readonly graceExpired: () => string | undefined;
  /** Why serving was refused: another reader of the input after stdio was confirmed. */
  readonly conflict: () => string | undefined;
  /** The loader reported stdio as the mode: from now on the input is read ahead for the transport. */
  readonly confirm: () => void;
  /** Hands over what was read so far; the owner reads no more. */
  readonly take: () => Array<Buffer | string>;
  readonly stop: () => void;
}

/** How much the stdio owner reads ahead before serving; there it stops reading (backpressure). */
const STDIO_INPUT_SHARED = 'The stdio input has another reader (a "data" or "readable" listener, or a pipe): stdio serving reads it alone';
const MAX_READ_AHEAD = MAX_STDIO_FRAME;
/**
 * How long loading may go on once the stdio input ended (stdin from /dev/null, or a client gone)
 * and stdio was confirmed as the mode, so a setup error is still reported (exit 2); a load still
 * running then is stopped and the command exits 2, so a load that never finishes cannot hold it.
 */
export const STDIN_EOF_LOAD_GRACE_MS = 5_000;

/**
 * The stdio streams' one owner from command start until the transport takes them over. Until the
 * loader confirms stdio as the mode (`confirm()`), it only observes: the first failure (an input
 * error, an output error, close or finish) and whether the input ended or closed, never reading,
 * resuming or pausing the caller's input. After `confirm()` the input is this run's, whoever paused
 * it: it reads the input ahead for the transport (`take()`), as a paused pipe reports its end only
 * once read. Another reader ("data" or "readable", a pipe included) at `confirm()` or before serving
 * is a conflict: reading stops, nothing is put back, that reader's stream is never paused, and
 * `conflict()` says why serving is refused (exit 2). At MAX_READ_AHEAD it stops reading ahead and
 * pauses the input, still listening (backpressure, never a failure), leaving the rest queued for the transport to
 * frame. After that pause the end can be seen only once serving reads it, so a load that never finishes is stopped only by
 * a signal, as a config that never finishes is. A failure aborts `signal` and `loadSignal`, so loading stops (its loader
 * killed once stdio is the mode) and serving never starts on a gone client; an end aborts
 * `signal` at once and `loadSignal` after STDIN_EOF_LOAD_GRACE_MS. A failure before start is
 * neither uncaught nor lost: the transport fails with it at start. `stop()` is idempotent and
 * leaves the streams' listeners as they were (a stream mid-destroy keeps an error sink until
 * that destroy has emitted); unless the transport took the input over (a setup error, say), it
 * pauses an input it read, so stdin's handle stops reading and the process can exit, and puts
 * back what it read (an input that ended keeps nothing; after a conflict nothing is put back).
 */
function watchStdio(input: Readable, output: Writable): StdioWatch {
  let failure: Error | undefined;
  const ended = new AbortController();
  const loading = new AbortController();
  let confirmed = false;
  let inputEnded = false;
  let grace: NodeJS.Timeout | undefined;
  let expired: string | undefined;
  const onError = (error: Error) => {
    failure ??= error;
    ended.abort();
    loading.abort();
  };
  const onOutputEnd = () => onError(new Error("The stdio output closed before serving started"));
  // Config loading never counts: the grace starts once the input ended and stdio is the mode.
  const armGrace = () => {
    if (!confirmed || !inputEnded || grace || loading.signal.aborted) return;
    grace = setTimeout(() => {
      expired = "The stdio input ended while loading";
      loading.abort();
    }, STDIN_EOF_LOAD_GRACE_MS);
  };
  const onInputEnd = () => {
    if (inputEnded) return;
    inputEnded = true;
    ended.abort();
    armGrace();
  };
  let chunks: Array<Buffer | string> = [];
  let readAhead = 0;
  let reading = false;
  /** This run resumed the input to read it: unless another reader remains, it pauses it again. */
  let started = false;
  let conflict: string | undefined;
  /** Stdio serving reads the input alone: another reader fails the run and is never paused for. */
  const onConflict = () => {
    conflict ??= STDIO_INPUT_SHARED;
    if (reading) input.off("data", onData);
    reading = false;
    // What this run read is no longer the whole stream: never put back.
    chunks = [];
    ended.abort();
    loading.abort();
  };
  /** Set by `take()`: the transport's one "data" listener is the handoff, not a conflict. */
  let handoff = false;
  const onNewListener = (event: string | symbol, listener: unknown) => {
    if (event === "data" && listener !== onData && handoff) handoff = false;
    else if ((event === "data" && listener !== onData) || event === "readable") onConflict();
  };
  const take = () => {
    if (reading) input.off("data", onData);
    reading = false;
    clearTimeout(grace);
    const read = chunks;
    chunks = [];
    return read;
  };
  const onData = (chunk: Buffer | string) => {
    chunks.push(chunk);
    readAhead += chunk.length;
    if (readAhead < MAX_READ_AHEAD) return;
    // Backpressure only, never a failure or an end: the rest waits in the input for the transport.
    // Still listening, so the input stays visibly read (another run on it is a conflict).
    input.pause();
  };
  input.on("error", onError);
  input.on("end", onInputEnd);
  input.on("close", onInputEnd);
  output.on("error", onError);
  output.on("close", onOutputEnd);
  output.on("finish", onOutputEnd);
  // A stream already gone before the command started emits nothing more.
  if (output.destroyed || output.writableEnded || output.writableFinished || output.errored) {
    onError(output.errored ?? new Error("The stdio output closed before serving started"));
  } else if (input.errored) onError(input.errored);
  else if (input.readableEnded || input.destroyed) onInputEnd();
  let stopped = false;
  let taken = false;
  return {
    failure: () => failure,
    signal: ended.signal,
    loadSignal: loading.signal,
    graceExpired: () => (failure === undefined ? expired : undefined),
    conflict: () => conflict,
    confirm() {
      if (confirmed || stopped) return;
      confirmed = true;
      // Stdio is the mode: the input is this run's alone from now on, resumed whoever paused it
      // (unpipe() pauses too); another reader, now or before serving, is a conflict.
      if (input.readableEnded || input.destroyed) {
        // Nothing left to read.
      } else if (input.listenerCount("data") > 0 || input.listenerCount("readable") > 0) onConflict();
      else {
        reading = true;
        started = true;
        // Guarded first: a reader another "newListener" hook adds as this run's listener goes on conflicts.
        input.on("newListener", onNewListener);
        input.on("data", onData);
        input.resume();
      }
      armGrace();
    },
    take() {
      taken = true;
      handoff = true;
      return take();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      // Not served on stdio: the input is the caller's again, paused with what was read put back.
      const sole = input.listenerCount("data") === (reading ? 1 : 0);
      const read = take();
      input.off("newListener", onNewListener);
      if (!taken && sole && started) {
        input.pause();
        if (!input.readableEnded && !input.destroyed) for (const chunk of read.reverse()) input.unshift(chunk);
      }
      releaseErrors(input, onError);
      input.off("end", onInputEnd);
      input.off("close", onInputEnd);
      releaseErrors(output, onError);
      output.off("close", onOutputEnd);
      output.off("finish", onOutputEnd);
    },
  };
}
