/**
 * `apifn mcp`: the CLI lists the MCP tools of a fixture router (or spec), or serves them over
 * Streamable HTTP against a local node:http fixture API. It loads the router in a child process
 * whose output it forwards.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { Agent, createServer, IncomingMessage, request as httpRequest, ServerResponse, type IncomingHttpHeaders, Server } from "node:http";
import { connect, Socket } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { getDefaultHighWaterMark } from "node:stream";
import { build } from "tsup";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Alias, parseDocument } from "yaml";
import { createMcpFnClient, streamableHttpTarget, type McpFnClient } from "@mcpfn/client";
import { McpFnServer } from "@mcpfn/core";
import { bindAliasesWithinBudget } from "../src/commands/check-parse.js";
import { forward, isOwnHost, LOADER_KILL_GRACE_MS, parseMcpArgv, runMcpCommand } from "../src/commands/mcp.js";
import { NO_MODE } from "../src/commands/mcp-args.js";
import { assertPlainData } from "../src/commands/mcp-plain-data.js";
import { runCli } from "../src/index.js";
import { withSignalAbort } from "../src/signals.js";
import { tempDir } from "./temp-dirs.js";

const PACKAGE_DIR = path.join(import.meta.dirname, "..");
const FIXTURE_DIR = path.join(import.meta.dirname, "fixtures", "mcp");
// Inside the package (and gitignored) so the build's external imports resolve from node_modules.
const BUILD_DIR = path.join(PACKAGE_DIR, ".cache", "mcp-test-build");
const BIN = path.join(BUILD_DIR, "bin.js");
// Obviously fake upstream credential; it must never reach the output or a tool result.
const UPSTREAM_KEY = "test-upstream-key";
const KEY_ENV = "APIFN_MCP_TEST_KEY";
const FIXTURE_ROUTER = path.join(FIXTURE_DIR, "router.ts");
const ONE_SERVER_SPEC = path.join(FIXTURE_DIR, "one-server.yml");
// A base URL nothing listens on, for runs that never call the API.
const BASE = "http://127.0.0.1:9";
const LIST_ARGV = ["mcp", "--base-url", BASE, "--list"];
const SAFE_TOOLS = ["getUser", "listUsers"];
const STOP_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
const LOADER_PID = /loader-pid=(\d+)/;
// Windows has no SIGTERM or SIGHUP delivery to a Node process (only Ctrl-C), as the README says.
const itWithSignals = it.skipIf(process.platform === "win32");

interface Received {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

/** The fixture API the served tools call, and what it received in the running test. */
let api: Server;
let apiUrl: string;
const received: Received[] = [];
const clients: McpFnClient[] = [];
const children: Array<ReturnType<typeof spawn>> = [];

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

beforeAll(async () => {
  // The CLI as published: the package's own bin entry and the loader it runs beside it, bundled
  // the way `tsup` builds them.
  await build({
    entry: { bin: path.join(PACKAGE_DIR, "src", "bin.ts"), "mcp-loader": path.join(PACKAGE_DIR, "src", "commands", "mcp-loader.ts") },
    format: ["esm"],
    outDir: BUILD_DIR,
    platform: "node",
    target: "node20",
    config: false,
    silent: true,
    clean: true,
    skipNodeModulesBundle: true,
    // .js as the package build names them (tsup picks .mjs when the working directory's package
    // is not an ES module package, as at the repository root).
    outExtension: () => ({ js: ".js" }),
  });
  api = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const url = req.url ?? "";
      if (req.method === "GET" && url.startsWith("/users/")) sendJson(res, 200, { id: url.slice(7), name: "Ada" });
      // Echoes the operator header, which the result must withhold.
      else if (req.method === "GET" && url === "/users") sendJson(res, 200, { echoed: req.headers["x-upstream-key"] });
      else if (req.method === "POST" && url === "/users") sendJson(res, 201, { id: "2", name: JSON.parse(body).name });
      else sendJson(res, 404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
}, 60_000);

afterEach(async () => {
  received.length = 0;
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = exitOf(child);
    child.kill("SIGKILL");
    await exited;
  }));
});

afterAll(async () => {
  api.closeAllConnections();
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env[KEY_ENV];
  return { ...env, NO_COLOR: "1", ...extra };
}

/**
 * Spawns the built CLI and registers it for cleanup, collecting what it prints. `stdin: "pipe"`
 * keeps its stdin an open pipe the test never writes or ends.
 */
function spawnBin(args: string[], options: { cwd?: string; env?: Record<string, string>; stdin?: "ignore" | "pipe"; nodeArgs?: string[] } = {}) {
  const child = spawn(process.execPath, [...(options.nodeArgs ?? []), BIN, ...args], { cwd: options.cwd ?? FIXTURE_DIR, env: options.env ?? childEnv(), stdio: [options.stdin ?? "ignore", "pipe", "pipe"] });
  children.push(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal }))
  );
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk: Buffer) => (output.stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output.stderr += chunk.toString()));
  return { child, output, closed };
}

/** The first match of `pattern` in the child's collected stderr; rejects with that stderr if the child closes first. */
function untilStderr(child: ReturnType<typeof spawn>, output: { stderr: string }, pattern: RegExp): Promise<RegExpExecArray> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      child.stderr?.off("data", check);
      child.off("close", closed);
    };
    const check = () => {
      const match = pattern.exec(output.stderr);
      if (!match) return false;
      stop();
      resolve(match);
      return true;
    };
    const closed = () => {
      if (check()) return;
      stop();
      reject(new Error(`exited before printing ${pattern}: ${output.stderr}`));
    };
    // spawnBin's collector was added first, so each chunk is in output.stderr when check runs.
    if (check()) return;
    child.stderr?.on("data", check);
    child.once("close", closed);
  });
}

/**
 * Starts the built CLI's `apifn mcp ... --http 0` (a free port) with the upstream key set and
 * resolves once it listens, with the endpoint it logged and what it has printed so far.
 */
async function startHttp(args: string[], cwd = FIXTURE_DIR, nodeArgs: string[] = []) {
  const { child, output } = spawnBin(["mcp", ...args, "--http", "0"], { cwd, nodeArgs, env: childEnv({ [KEY_ENV]: UPSTREAM_KEY }) });
  // The whole line: a chunk may end inside the URL.
  const [, url] = await untilStderr(child, output, /listening on (http:\/\/\S+)\n/);
  return { child, endpoint: new URL(url), output };
}

async function connectClient(endpoint: URL): Promise<McpFnClient> {
  const client = createMcpFnClient({ target: streamableHttpTarget(endpoint) });
  clients.push(client);
  await client.connect();
  return client;
}

const httpClient = async (args: string[], cwd = FIXTURE_DIR) => connectClient((await startHttp(args, cwd)).endpoint);

async function expectTools(client: McpFnClient, names = SAFE_TOOLS): Promise<void> {
  expect((await client.tools.listAll()).map((tool) => tool.name).sort()).toEqual(names);
}

/** The upstream got the --header-env header; the tool result does not carry its value. */
function expectKeySentNotReturned(request: Received, result: unknown): void {
  expect(request.headers["x-upstream-key"]).toBe(UPSTREAM_KEY);
  expect(JSON.stringify(result)).not.toContain(UPSTREAM_KEY);
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2_000 });
    const settle = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

/** Runs the built CLI to completion. */
async function runBin(args: string[], options: Parameters<typeof spawnBin>[1] = {}) {
  const { closed, output } = spawnBin(args, options);
  const { code } = await closed;
  return { code, ...output };
}

/** Runs the CLI in process, optionally capturing cac's console help and observing stderr. */
async function runCaptured(
  argv: string[],
  { cwd = FIXTURE_DIR, captureConsole = false, onStderr }: {
    cwd?: string;
    captureConsole?: boolean;
    onStderr?: (stderr: string) => void;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const log = captureConsole ? vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    stdout += `${values.join(" ")}\n`;
  }) : undefined;
  try {
    const code = await runCli(argv, {
      cwd,
      stdout: (text) => (stdout += text),
      stderr: (text) => {
        stderr += text;
        onStderr?.(stderr);
      },
    });
    return { code, stdout, stderr };
  } finally {
    log?.mockRestore();
  }
}

/** Asserts a usage or setup failure: exit 2, nothing on stdout, and `message` on stderr. `label` names the case in a table. */
function expectUsageFailure(
  result: { code: number | null; stdout: string; stderr: string },
  message: string | RegExp,
  label: Record<string, unknown> = {},
): void {
  const stderr = typeof message === "string" ? expect.stringContaining(message) : expect.stringMatching(message);
  expect({ ...label, code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({ ...label, code: 2, stdout: "", stderr });
}

/** What `promise` settles to, or "still running" if it has not settled within `ms`. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "still running"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"still running">((resolve) => (timer = setTimeout(() => resolve("still running"), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function exitOf(child: ReturnType<typeof spawn>) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

async function configDir(prefix: string, source: string): Promise<string> {
  const dir = await tempDir(prefix);
  await writeFile(path.join(dir, "apifn.config.ts"), source);
  return dir;
}

/** A config whose `prelude` runs at import, naming the fixture router with `mcp` over a base URL nothing listens on. */
function fixtureRouterConfig(prefix: string, prelude = "", mcp: Record<string, unknown> = {}): Promise<string> {
  return configDir(prefix, `${prelude}export default ${JSON.stringify({ router: FIXTURE_ROUTER, mcp: { baseUrl: BASE, ...mcp } })};\n`);
}

/** Asserts a --list run: exit 0 and stdout that starts with the table header for `count` tools. `label` names the case. */
function expectToolTable(result: { code: number | null; stdout: string }, count: number, label: Record<string, unknown> = {}): void {
  const header = expect.stringMatching(new RegExp(`^Tools \\(${count}\\):\\n`));
  expect({ ...label, code: result.code, stdout: result.stdout }).toEqual({ ...label, code: 0, stdout: header });
}

/** The process `pid` no longer exists. */
function expectProcessGone(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

/**
 * A stderr sink that collects what it is given and resolves `seen` with the first match of
 * `pattern`; once it matches, `onMatch` runs on every write (and may throw, as a closed sink does).
 */
function stderrCapture(pattern: RegExp, onMatch: () => void = () => {}) {
  let found!: (match: RegExpExecArray) => void;
  const capture = {
    text: "",
    match: undefined as RegExpExecArray | undefined,
    seen: new Promise<RegExpExecArray>((resolve) => (found = resolve)),
    write: (text: string) => {
      capture.text += text;
      capture.match ??= pattern.exec(capture.text) ?? undefined;
      if (!capture.match) return;
      found(capture.match);
      onMatch();
    },
  };
  return capture;
}

/** Source of one GET route literal for a generated router module; `meta` is a source expression. */
function route(routePath: string, meta: string): string {
  return `{ method: "GET", path: "${routePath}", handler: async () => Response.json({}), meta: ${meta} }`;
}

/** Source of a router module: `prelude`, then a default export whose getRoutes() returns `routes`. */
function routerModule(prelude: string, ...routes: string[]): string {
  return `${prelude}export default { getRoutes: () => [${routes.join(", ")}] };\n`;
}

/** Sends `signal` to the child and expects it to end by that signal within `ms`. */
async function expectEndsBySignal(child: ReturnType<typeof spawn>, signal: NodeJS.Signals, ms: number): Promise<void> {
  const exited = exitOf(child);
  child.kill(signal);
  const outcome = await settleWithin(exited, ms);
  expect({ signal, outcome }).toEqual({ signal, outcome: { code: null, signal } });
}

/** Records the console's methods and process.stdout.write; the function it returns asserts they are still the same. */
function consoleState(): (when: string) => void {
  const methods = ["log", "info", "debug", "dir", "table", "warn", "error", "trace"] as const;
  const read = () => ({ write: process.stdout.write, ...Object.fromEntries(methods.map((name) => [name, console[name]])) });
  const before = read();
  return (when) => {
    const now = read();
    for (const [name, value] of Object.entries(before)) expect({ when, name, same: now[name as keyof typeof now] === value }).toEqual({ when, name, same: true });
  };
}

/** What the fixture config and router print at import (console, process.stdout and fd 1). */
const FIXTURE_IMPORT_LINES = ["fixture config loaded", "fixture config banner", "fixture config fd1", "fixture router loaded", "fixture router banner", "fixture router fd1"];

describe("apifn mcp --http (built CLI)", () => {
  it("lists only safe operations by default and calls one with the --header-env header", async () => {
    const client = await httpClient(["--base-url", apiUrl, "--header-env", `X-Upstream-Key=${KEY_ENV}`]);
    expect(client.getServerVersion()).toMatchObject({ name: "Fixture API", version: "2.3.4" });
    await expectTools(client);

    const result = await client.tools.call("getUser", { path: { id: "42" } });
    expect(result.structuredContent).toEqual({ id: "42", name: "Ada" });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "GET", url: "/users/42" });
    expectKeySentNotReturned(received[0], result);

    // An upstream that echoes the header back: the value still never reaches the client.
    const echoed = await client.tools.call("listUsers", {});
    expectKeySentNotReturned(received[1], echoed);
  }, 30_000);

  // Node 18 has no global `crypto` by default; this flag takes it away on the versions that still have the flag.
  it.skipIf(!process.allowedNodeEnvironmentFlags.has("--no-experimental-global-webcrypto"))("serves where Node has no global crypto", async () => {
    const { endpoint } = await startHttp(["--base-url", apiUrl], FIXTURE_DIR, ["--no-experimental-global-webcrypto"]);
    const client = await connectClient(endpoint);
    await expectTools(client);
    expect((await client.tools.call("getUser", { path: { id: "42" } })).structuredContent).toEqual({ id: "42", name: "Ada" });
  }, 30_000);

  it("exposes and calls mutations only with --allow-mutations", async () => {
    const client = await httpClient(["--base-url", apiUrl, "--allow-mutations"]);
    await expectTools(client, ["createUser", ...SAFE_TOOLS]);
    const result = await client.tools.call("createUser", { body: { name: "Grace" } });
    expect(result.structuredContent).toEqual({ id: "2", name: "Grace" });
    expect(received[0]).toMatchObject({ method: "POST", url: "/users", body: JSON.stringify({ name: "Grace" }) });
  }, 30_000);

  it("never serves a route marked internal or hidden, and names no reference URL when it skips an operation", async () => {
    const dir = await tempDir("apifn-mcp-http-hidden-");
    const reference = "https://files.example.test/api.json?test-reference-text";
    await writeFile(
      path.join(dir, "router.ts"),
      routerModule(
        "",
        route("/users", `{ operationId: "listUsers", responses: { 200: { description: "Users" } } }`),
        route("/internal", `{ operationId: "getInternal", internal: true }`),
        route("/hidden", `{ operationId: "getHidden", hidden: true }`),
        route("/linked", `{ operationId: "getLinked", query: { q: { $ref: ${JSON.stringify(reference)} } }, responses: { 200: { description: "Linked" } } }`)
      )
    );
    const { endpoint, output } = await startHttp(["router.ts", "--base-url", apiUrl], dir);
    const client = await connectClient(endpoint);
    await expectTools(client, ["listUsers"]);
    for (const name of ["getInternal", "getHidden"]) {
      const outcome = await client.tools.call(name, {}).catch((error: unknown) => ({ isError: true, error }));
      expect({ name, isError: outcome.isError }).toEqual({ name, isError: true });
    }
    expect(received).toEqual([]);
    expect(output.stderr).toContain("GET /linked (getLinked): [");
    expect(output.stderr).not.toMatch(/internal|hidden|test-reference-text/i);
  }, 30_000);

  it("serves --http when the config's mcp block sets list, and on the config's mcp.http without a mode flag", async () => {
    const flagged = await fixtureRouterConfig("apifn-mcp-flag-mode-", "", { baseUrl: apiUrl, list: true });
    await expectTools(await httpClient([], flagged));

    const configured = await fixtureRouterConfig("apifn-mcp-config-mode-", "", { baseUrl: apiUrl, http: 0 });
    const { child, output } = spawnBin(["mcp"], { cwd: configured });
    const [, url] = await untilStderr(child, output, /listening on (http:\/\/\S+)\n/);
    await expectTools(await connectClient(new URL(url)));
  }, 30_000);

  it("serves /mcp on 127.0.0.1 only, to requests whose Host names it", async () => {
    const { endpoint } = await startHttp(["--base-url", apiUrl]);
    expect(endpoint.href).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const port = Number(endpoint.port);
    await expectTools(await connectClient(new URL("?x=1", endpoint)));

    // Bound to the IPv4 loopback address only: no other interface accepts a connection.
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((entry) => entry !== undefined && !entry.internal && entry.family === "IPv4")
      .map((entry) => entry!.address);
    for (const host of [...others, "::1"]) expect({ host, connected: await canConnect(host, port) }).toEqual({ host, connected: false });

    const statusFor = (headers: Record<string, string>, requestPath = "/mcp", method = "GET") =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: requestPath, method, headers, agent: false }, (res) => {
          res.destroy();
          resolve(res.statusCode);
        });
        req.once("error", reject);
        req.end();
      });
    const own = `127.0.0.1:${port}`;
    for (const requestPath of ["/", "/other", "/mcp/", "//other.example.test/mcp", "http://other.example.test/mcp"]) {
      expect(await statusFor({ host: own }, requestPath), requestPath).toBe(404);
    }
    for (const headers of [
      { host: "rebound.example.test" },
      { host: `rebound.example.test:${port}` },
      { host: "127.0.0.1" },
      { host: `localhost.:${port}`, origin: `http://localhost.:${port}` },
      // This server's own Host, sent by a page of another origin.
      { host: own, origin: "https://page.example.test" },
    ]) {
      for (const method of ["GET", "POST"]) {
        expect({ headers, method, status: await statusFor(headers, "/mcp", method) }).toEqual({ headers, method, status: 403 });
      }
    }
  }, 30_000);

  it("refuses a second Host however many headers come before it", async () => {
    const { endpoint } = await startHttp(["--base-url", apiUrl]);
    const socket = connect({ host: "127.0.0.1", port: Number(endpoint.port) });
    const status = new Promise<string>((resolve, reject) => {
      socket.once("data", (chunk: Buffer) => resolve(chunk.toString().split("\r\n", 1)[0]));
      socket.once("error", reject);
    });
    // Past Node's default limit of 2,000 headers, within its limit on their total size.
    socket.write(`GET /mcp HTTP/1.1\r\nHost: ${endpoint.host}\r\n${"a:1\r\n".repeat(2_100)}Host: other.example.test\r\n\r\n`);
    expect(await status).toBe("HTTP/1.1 403 Forbidden");
    socket.destroy();
  }, 30_000);

  it("keeps serving after clients that go away in the middle of a request", async () => {
    const { child, endpoint, output } = await startHttp(["--base-url", apiUrl]);
    const headers = `Host: ${endpoint.host}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n`;
    for (const [request, wait] of [
      [`POST /mcp HTTP/1.1\r\n${headers}Content-Length: 1000\r\n\r\n{"jsonrpc":`, 50],
      [`POST /mcp HTTP/1.1\r\n${headers}Content-Length: 1000\r\n\r\n`, 0],
      [`GET /mcp HTTP/1.1\r\n${headers}\r\n`, 50],
    ] as const) {
      const socket = connect({ host: "127.0.0.1", port: Number(endpoint.port) });
      socket.on("error", () => {});
      await new Promise<void>((resolve) => socket.write(request, () => setTimeout(resolve, wait)));
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.destroy();
      await closed;
    }
    await expectTools(await connectClient(endpoint));
    expect(child.exitCode).toBe(null);
    expect(output.stderr).not.toMatch(/Error|\n\s+at /);
  }, 30_000);

  it("answers the next request on a connection whose last request body it did not read", async () => {
    const { endpoint } = await startHttp(["--base-url", apiUrl]);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const post = (extra: Record<string, string>, body: string) =>
      new Promise<{ status?: number; reused: boolean }>((resolve, reject) => {
        const req = httpRequest(endpoint, { method: "POST", agent, headers: { ...headers, ...extra }, timeout: 5_000 }, (res) => {
          res.resume();
          res.once("end", () => resolve({ status: res.statusCode, reused: req.reusedSocket }));
        });
        req.once("timeout", () => req.destroy(new Error("no answer")));
        req.once("error", reject);
        req.end(body);
      });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    try {
      // Refused from its headers, and refused part way through (over the transport's 4 MiB limit).
      expect(await post({ origin: "https://page.example.test" }, "x".repeat(1_000_000))).toEqual({ status: 403, reused: false });
      expect(await post({}, list)).toEqual({ status: 200, reused: true });
      expect((await post({ "transfer-encoding": "chunked" }, "x".repeat(8_000_000))).status).toBe(413);
      expect((await post({}, list)).status).toBe(200);
    } finally {
      agent.destroy();
    }
  }, 30_000);

  it("exits 2 with one line and no stack trace when the port is taken", async () => {
    const { port } = new URL(apiUrl);
    const result = await runBin(["mcp", "--spec", ONE_SERVER_SPEC, "--http", port], { cwd: await tempDir("apifn-mcp-taken-") });
    expect(result).toEqual({ code: 2, stdout: "", stderr: `listen EADDRINUSE: address already in use 127.0.0.1:${port}\n` });
  }, 30_000);

  itWithSignals("writes nothing to stdout, and on SIGTERM, SIGINT or SIGHUP closes the server and ends by that signal", async () => {
    for (const signal of STOP_SIGNALS) {
      const { child, endpoint, output } = await startHttp(["--base-url", apiUrl]);
      await expectTools(await connectClient(endpoint));
      // A request still open when the signal arrives does not hold the server.
      const open = connect({ host: "127.0.0.1", port: Number(endpoint.port) });
      open.on("error", () => {});
      await new Promise<void>((resolve) => open.write(`POST /mcp HTTP/1.1\r\nHost: ${endpoint.host}\r\nContent-Length: 10\r\n\r\n{`, () => resolve()));
      await expectEndsBySignal(child, signal, 10_000);
      open.destroy();
      expect(await canConnect("127.0.0.1", Number(endpoint.port))).toBe(false);
      expect(output.stdout).toBe("");
      // What the config and router print at import goes to stderr, as do the skipped operations.
      for (const line of [...FIXTURE_IMPORT_LINES, "router dir"]) expect(output.stderr).toContain(line);
      expect(output.stderr).toContain("POST /users (createUser): [mutation-not-allowed]");
      // Closed by the signal, not by a failure: nothing uncaught, no stack trace.
      expect({ signal, stderr: output.stderr }).toEqual({ signal, stderr: expect.not.stringMatching(/Error|\n\s+at /) });
    }
  }, 60_000);
});

describe("apifn mcp --http requests (in process)", () => {
  it.each([
    ["localhost", "/mcp", 204],
    ["127.0.0.1:80", "/mcp?x=1", 204],
    [["127.0.0.1:80", "other.example.test"], "/mcp", 403],
    [["other.example.test", "127.0.0.1:80"], "/mcp", 403],
    [[], "/mcp", 403],
    ["127.0.0.1:80", "/other/../mcp", 404],
    ["127.0.0.1:80", "/%2e/mcp", 404],
    ["127.0.0.1:80", "http://127.0.0.1/mcp", 404],
    ["127.0.0.1:80", "http://[", 404],
    ["other.example.test", "/mcp", 403],
  ] as const)("routes Host %s and target %s on port 80", async (host, target, status) => {
    const req = new IncomingMessage(new Socket());
    req.method = "GET";
    req.url = target;
    req.headersDistinct = { host: [host].flat() };
    const res = new ServerResponse(req);
    const handler = vi.fn(async (_request: Request) => new Response(null, { status: 204 }));

    await forward(handler, req, res, 80);

    expect(res.statusCode).toBe(status);
    if (status === 204) {
      expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: `http://127.0.0.1${target}` }));
    } else {
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["localhost:8080", 8080, true],
    ["LOCALHOST:8080", 8080, true],
    ["127.0.0.1:8080", 8080, true],
    ["localhost", 80, true],
    [undefined, 8080, false],
    ["", 8080, false],
    ["localhost", 8080, false],
    ["localhost:8081", 8080, false],
    ["localhost.:8080", 8080, false],
    ["localhost.", 80, false],
    ["localhost.example.test:8080", 8080, false],
    ["[::1]:8080", 8080, false],
  ] as const)("accepts only its own loopback Host: %s on port %i is %s", (host, port, own) => {
    expect(isOwnHost(host, port)).toBe(own);
  });

  it("resolves 0 and frees the port when the caller aborts, leaving the console and process.stdout alone", async () => {
    const unchanged = consoleState();
    const stop = new AbortController();
    const log = stderrCapture(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp\n/);
    const run = runCli(["mcp", "--base-url", BASE, "--http", "0"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: log.write, signal: stop.signal });
    const port = Number((await log.seen)[1]);
    unchanged("while serving --http");
    expect(await canConnect("127.0.0.1", port)).toBe(true);
    stop.abort();
    expect(await run).toBe(0);
    unchanged("after --http");
    expect(await canConnect("127.0.0.1", port)).toBe(false);
  }, 30_000);

  it.each(["just before", "while"])("resolves 0 when the caller aborts %s the port is opened", async (when) => {
    const stop = new AbortController();
    const listen = Server.prototype.listen;
    const spy = vi.spyOn(Server.prototype, "listen").mockImplementation(function (this: Server, ...args: unknown[]) {
      Reflect.apply(listen, this, args);
      stop.abort();
      return this;
    });
    let stderr = "";
    try {
      // The API fixture holds this port, so a failed listen would otherwise exit 2.
      const code = await runCli(["mcp", "--base-url", BASE, "--http", new URL(apiUrl).port], {
        cwd: FIXTURE_DIR, stdout: () => {}, signal: stop.signal,
        stderr: (text) => {
          stderr += text;
          if (when === "just before" && text.startsWith("Skipped operations")) stop.abort();
        },
      });
      expect({ code, listens: spy.mock.calls.length }).toEqual({ code: 0, listens: when === "while" ? 1 : 0 });
      expect(stderr).not.toMatch(/EADDRINUSE|listening on/);
    } finally {
      spy.mockRestore();
    }
  }, 30_000);

  it("reports nothing as it starts with --quiet, but still serves", async () => {
    const stop = new AbortController();
    const forwarded = vi.fn();
    const createServerHandler = vi.spyOn(McpFnServer.prototype, "createWebStandardHandler");
    try {
      const run = runCli(["mcp", "--spec", ONE_SERVER_SPEC, "--http", "0", "--quiet"], {
        cwd: await tempDir("apifn-mcp-quiet-"), stdout: forwarded, stderr: forwarded, signal: stop.signal,
      });
      await vi.waitFor(() => expect(createServerHandler).toHaveBeenCalled(), { timeout: 10_000 });
      expect(await settleWithin(run, 200)).toBe("still running");
      stop.abort();
      expect(await run).toBe(0);
      expect(forwarded.mock.calls.flat().join("")).toBe("");
    } finally {
      stop.abort();
      createServerHandler.mockRestore();
    }
  }, 30_000);

  it("exits 2 and frees the port when writeStderr throws on the listening line", async () => {
    const log = stderrCapture(/listening on http:\/\/127\.0\.0\.1:(\d+)\/mcp\n/, () => {
      throw new Error("sink closed");
    });
    const run = runCli(["mcp", "--base-url", BASE, "--http", "0"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: log.write });
    const port = Number((await log.seen)[1]);
    expect(await run).toBe(2);
    expect(await canConnect("127.0.0.1", port)).toBe(false);
  }, 30_000);
});

describe("apifn mcp --list and setup errors (built CLI)", () => {
  it("prints the tool table and skipped operations, then exits 0", async () => {
    const result = await runBin(LIST_ARGV);
    expectToolTable(result, 2);
    expect(result.stdout).toMatchSnapshot();
    // The config and router write to the console, process.stdout and file descriptor 1 at import:
    // stderr, not the table.
    for (const line of FIXTURE_IMPORT_LINES) {
      expect(result.stdout).not.toContain(line);
      expect(result.stderr).toContain(line);
    }
  }, 30_000);

  it("exits 2 without --base-url when the spec lists no servers or several", async () => {
    const none = await runBin(["mcp", "--list"]);
    expectUsageFailure(none, "The spec lists no servers; pass --base-url <url>.");
    const several = await runBin(["mcp", "--spec", "two-servers.yml", "--list"]);
    expectUsageFailure(several, "The spec lists 2 servers; pass --base-url <url> to choose one.");
    // --base-url resolves both.
    expect((await runBin(["mcp", "--spec", "two-servers.yml", "--base-url", "https://two.example.test", "--list"])).code).toBe(0);
  }, 30_000);

  it("exits 2 naming a missing --header-env variable, never another header's value", async () => {
    const result = await runBin(
      ["mcp", "--base-url", BASE, "--header-env", `X-Upstream-Key=${KEY_ENV}`, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING", "--list"],
      { env: childEnv({ [KEY_ENV]: UPSTREAM_KEY }) }
    );
    expectUsageFailure(result, "Environment variable APIFN_MCP_TEST_MISSING is not set");
    expect(result.stderr + result.stdout).not.toContain(UPSTREAM_KEY);
  }, 30_000);

  it("exits 2 with one stderr line, before the router loads and without waiting on stdin, when neither --list nor --http selects a mode", async () => {
    // No config: the refusal is all it prints. stdin stays an open pipe the command never reads.
    const bare = await runBin(["mcp", "--base-url", BASE], { cwd: await tempDir("apifn-mcp-no-mode-"), stdin: "pipe" });
    expect(bare).toEqual({ code: 2, stdout: "", stderr: `${NO_MODE}\n` });
    expect(NO_MODE).toMatch(/^apifn mcp: stdio serving is not available yet; pass --list .* --http <port> /);
    // The fixture config prints at import (to stderr) and selects no mode: the router never loads.
    const fixture = await runBin(["mcp"], { stdin: "pipe" });
    expectUsageFailure(fixture, NO_MODE);
    expect(fixture.stderr.endsWith(`fixture config fd1\n${NO_MODE}\n`)).toBe(true);
    expect(fixture.stderr).not.toContain("fixture router loaded");
  }, 30_000);
});

describe("apifn mcp options and config (in process)", () => {
  it("names the environment variable, never the header text or a value, when a header cannot be used", async () => {
    const syntax = "--header-env expects <Header>=<ENV_VAR>";
    const spaced = "Bearer test-header-text";
    const token = "test-header-text";
    const list = (cwd: string, ...argv: string[]) => runCaptured(["mcp", "--list", "--base-url", BASE, ...argv], { cwd });
    vi.stubEnv(KEY_ENV, "test-value-\u00e9");
    try {
      const configured = await fixtureRouterConfig("apifn-mcp-header-name-", "", { headers: { [spaced]: KEY_ENV } });
      for (const [result, message] of [
        [await list(FIXTURE_DIR, "--header-env", `${spaced}=${KEY_ENV}`), syntax],
        [await list(FIXTURE_DIR, "--header-env", `${spaced}=APIFN_MCP_TEST_MISSING`), syntax],
        [await list(FIXTURE_DIR, "--header-env", `${token}=APIFN_MCP_TEST_MISSING`), "Environment variable APIFN_MCP_TEST_MISSING is not set"],
        [await list(FIXTURE_DIR, "--header-env", `${token}=${KEY_ENV}`), `Environment variable ${KEY_ENV} must hold only printable ASCII`],
        [await list(configured), `The header read from environment variable ${KEY_ENV} has an invalid name`],
      ] as const) {
        expectUsageFailure(result, message);
        expect(result.stderr).not.toContain(token);
        expect(result.stderr).not.toContain("test-value");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("shows control and formatting characters of a spec as escapes, one row per operation, and selects tools as before", async () => {
    const dir = await tempDir("apifn-mcp-display-");
    const operationId = "first\nsecond\u001b\u202e";
    const shown = "first\\x0asecond\\x1b\\u202e";
    const spec = (server: string) => JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Spec API", version: "0.9.0" },
      servers: [{ url: server }],
      paths: {
        "/ping": { get: { operationId, responses: { 200: { description: "Pong" } } } },
        "/skipped": {
          get: { operationId: "skipped", parameters: [{ name: "a\nb", in: "cookie", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" } } },
        },
      },
    });
    await writeFile(path.join(dir, "openapi.json"), spec(BASE));
    const list = (...argv: string[]) => runCaptured(["mcp", "--spec", "openapi.json", "--list", ...argv], { cwd: dir });
    const all = await list();
    expectToolTable(all, 1);
    expect(all.stdout.split("\n")).toEqual([
      "Tools (1):",
      expect.stringContaining(`GET /ping (${shown})  read-only`),
      "Skipped operations (1):",
      expect.stringContaining("a\\x0ab"),
      "",
    ]);
    expect(all.stdout.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    // Selectors still match the operationId as the spec writes it, not as it is shown.
    expectToolTable(await list("--include", operationId), 1);
    expectToolTable(await list("--exclude", operationId), 0);
    await writeFile(path.join(dir, "openapi.json"), spec("https://{a\n\u001b}.example.test"));
    expectUsageFailure(await list(), "server variable 'a\\x0a\\x1b' has no default");
  }, 60_000);

  it("lists a router's secured route through the mcp block's securitySchemes", async () => {
    const dir = await tempDir("apifn-mcp-schemes-");
    await writeFile(
      path.join(dir, "router.ts"),
      routerModule("", route("/users", `{ operationId: "listUsers", security: Array(2).fill({ keyAuth: [] }), responses: { 200: { description: "Users" } } }`))
    );
    const list = async (config: string, argv: string[]) => {
      await writeFile(path.join(dir, "apifn.config.ts"), `export default ${config};\n`);
      return runCaptured(["mcp", "--list", ...argv], { cwd: dir });
    };
    const router = (schemes: string) => `{ router: "./router.ts", mcp: { headers: { "X-Upstream-Key": "PATH" }, securitySchemes: ${schemes} } }`;
    const declared = await list(router(`{ keyAuth: { type: "apiKey", in: "header", name: "X-Upstream-Key" } }`), ["--base-url", BASE]);
    expectToolTable(declared, 1);
    expect(declared.stdout).toMatch(/^ {2}listUsers /m);
    // A scheme the block does not declare still does not resolve, so its route is skipped.
    const undeclared = await list(router("{}"), ["--base-url", BASE]);
    expectToolTable(undeclared, 0);
    expect(undeclared.stdout).toContain('[unsupported-by-executor] the security scheme "keyAuth"');
    // A spec declares its own components.securitySchemes: the block's field is refused, not ignored.
    const spec = await list(`{ mcp: { spec: ${JSON.stringify(ONE_SERVER_SPEC)}, securitySchemes: {} } }`, []);
    expectUsageFailure(spec, "mcp.securitySchemes applies only to router documents");
  }, 60_000);

  it("leaves out routes marked internal or hidden, as generate does", async () => {
    const dir = await tempDir("apifn-mcp-internal-");
    const responses = `responses: { 200: { description: "OK" } }`;
    await writeFile(
      path.join(dir, "router.ts"),
      routerModule(
        "",
        route("/users", `{ operationId: "listUsers", internal: false, ${responses} }`),
        route("/admin", `{ operationId: "getAdmin", internal: true, ${responses} }`),
        route("/stats", `{ operationId: "getStats", hidden: true, security: [{ keyAuth: [] }], ${responses} }`),
        // Nothing else in an internal route's meta is read, as generate reads nothing else there.
        route("/unread", `{ internal: true, get security() { throw new Error("read"); }, get responses() { throw new Error("read"); } }`)
      )
    );
    const result = await runCaptured(["mcp", "./router.ts", "--list", "--base-url", BASE], { cwd: dir });
    expect(result).toMatchObject({ code: 0, stdout: "Tools (1):\n  listUsers  GET /users (listUsers)  read-only\n" });
  }, 60_000);

  it.each([
    ["a relative server URL", `{ "openapi": "3.1.0", "servers": [{ "url": "/api?token=test-spec-credential" }], "paths": {} }`, "server URL is not an absolute http(s) URL"],
    ["a syntax error", `openapi: 3.1.0\nx-key: "test-spec-credential" test-spec-credential\n`, /openapi\.yml is not valid YAML or JSON: [A-Z_]+ at line 2, column \d+/],
    ["an unresolved alias", "openapi: 3.1.0\nx-key: *test-spec-credential\n", "openapi.yml is not valid YAML or JSON: an alias cannot be resolved"],
    ["a collection as a mapping key", "openapi: 3.1.0\nservers: []\nx-key: { { test-spec-credential: 1 }: 2 }\n", "lists no servers"],
    ["an unknown tag", "openapi: 3.1.0\nservers: []\nx-key: !test-spec-credential value\n", /openapi\.yml: YAML warning TAG_RESOLVE_FAILED at line 3, column \d+\n[^]*lists no servers/],
  ] as const)("refuses a spec with %s without printing its text", async (_name, source, message) => {
    const dir = await tempDir("apifn-mcp-spec-text-");
    await writeFile(path.join(dir, "openapi.yml"), source);
    const result = await runCaptured(["mcp", "--spec", "openapi.yml", "--list"], { cwd: dir });
    expectUsageFailure(result, message);
    expect(result.stderr).not.toContain("test-spec-credential");
  }, 60_000);

  it("names no reference or dialect URL in a skip reason: it may carry a credential", async () => {
    const dir = await tempDir("apifn-mcp-reference-text-");
    const reference = "https://files.example.test/api.json?test-reference-text";
    const operation = (schema: object) => ({ get: { responses: { 200: { description: "OK" } }, parameters: [{ name: "q", in: "query", schema }] } });
    await writeFile(path.join(dir, "openapi.json"), JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Spec API", version: "0.9.0" },
      servers: [{ url: BASE }],
      paths: {
        "/item": { $ref: reference },
        "/fragment": { $ref: `#${reference}` },
        "/external": operation({ $ref: reference }),
        "/local": operation({ $ref: `#${reference}` }),
        "/dialect": operation({ $schema: reference, type: "string" }),
      },
    }));
    const result = await runCaptured(["mcp", "--spec", "openapi.json", "--list"], { cwd: dir });
    expectToolTable(result, 0);
    expect(result.stdout.match(/\[[a-z-]+\]/g)).toEqual(["[external-ref]", "[unsupported-ref]", "[external-ref]", "[unsupported-ref]", "[unsupported-dialect]"]);
    expect(result.stdout + result.stderr).not.toMatch(/test-reference-text|files\.example\.test/);
  }, 60_000);

  it("converts aliases without searching the document for each one", () => {
    const resolve = vi.spyOn(Alias.prototype, "resolve");
    try {
      const document = parseDocument(`a: &a { x: 1 }\nb: [*a, *a]\nc: &a { x: 2 }\nd: *a\n`);
      bindAliasesWithinBudget(document);
      expect(document.toJS({ maxAliasCount: -1 })).toEqual({ a: { x: 1 }, b: [{ x: 1 }, { x: 1 }], c: { x: 2 }, d: { x: 2 } });
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });

  it("reads a YAML spec that names one anchor many times, within a limit on the whole document", async () => {
    const dir = await tempDir("apifn-mcp-anchors-");
    const head = `openapi: 3.1.0\ninfo: { title: Spec API, version: 1.0.0 }\nservers: [{ url: "${BASE}" }]\n`;
    const paths = Array.from({ length: 150 }, (_, index) => `  /r${index}: { get: { operationId: op${index}, responses: *ok } }\n`).join("");
    await writeFile(path.join(dir, "shared.yml"), `${head}x-ok: &ok { "200": { description: OK } }\npaths:\n${paths}`);
    expectToolTable(await runCaptured(["mcp", "--spec", "shared.yml", "--list"], { cwd: dir }), 150);
    // Each level names the one before ten times: a small file that expands without bound.
    const levels = Array.from({ length: 9 }, (_, index) => `x-l${index + 1}: &l${index + 1} [${Array(10).fill(`*l${index}`).join(", ")}]\n`).join("");
    await writeFile(path.join(dir, "bomb.yml"), `${head}x-l0: &l0 [a]\n${levels}paths: {}\n`);
    expectUsageFailure(await runCaptured(["mcp", "--spec", "bomb.yml", "--list"], { cwd: dir }), "bomb.yml is too large: the YAML aliases expand to more than");
  }, 60_000);

  it("uses the spec's single servers entry, with its variable defaults, as the base URL", async () => {
    const dir = await tempDir("apifn-mcp-spec-");
    const list = async (variable: object) => {
      await writeFile(
        path.join(dir, "openapi.json"),
        JSON.stringify({
          openapi: "3.1.0",
          info: { title: "Spec API", version: "0.9.0" },
          servers: [{ url: "{scheme}://127.0.0.1:9", variables: { scheme: variable } }],
          paths: { "/ping": { get: { operationId: "ping", responses: { 200: { description: "Pong" } } } } },
        })
      );
      return runCaptured(["mcp", "--spec", "openapi.json", "--list"], { cwd: dir });
    };
    expectToolTable(await list({ default: "http" }), 1);
    expectUsageFailure(await list({}), "The spec's server variable 'scheme' has no default; pass --base-url <url>.");
    expectUsageFailure(await list({ default: "ftp" }), "server URL is not an absolute http(s) URL");
  }, 60_000);

  it("lists mutations with --allow-mutations and deprecated operations with --include-deprecated", async () => {
    const mutations = await runCaptured([...LIST_ARGV, "--allow-mutations"]);
    expectToolTable(mutations, 3);
    expect(mutations.stdout).toMatch(/^ {2}createUser +POST \/users .* mutating$/m);
    const deprecated = await runCaptured([...LIST_ARGV, "--include-deprecated"]);
    expectToolTable(deprecated, 3);
    expect(deprecated.stdout).toMatch(/^ {2}getLegacy +GET \/legacy /m);
  }, 60_000);

  it("applies the config's mcp block, with flags winning", async () => {
    const dir = await fixtureRouterConfig("apifn-mcp-config-", "", { allowMutations: true, prefix: "cfg_", exclude: ["listUsers"] });
    const fromConfig = await runCaptured(["mcp", "--list"], { cwd: dir });
    expect(fromConfig.code).toBe(0);
    expect(fromConfig.stdout).toMatch(/cfg_createUser .* mutating/);
    expect(fromConfig.stdout).not.toContain("cfg_listUsers");

    // cac would read `007` as the number 7; the prefix is passed as written.
    const flagged = await runCaptured(["mcp", "--list", "--prefix", "007", "--exclude", "createUser"], { cwd: dir });
    expect(flagged.stdout).toContain("007listUsers");
    expect(flagged.stdout).not.toMatch(/^ +007createUser/m);
    expect(flagged.stdout).not.toContain("cfg_");
  }, 60_000);

  // Port 0 would serve until aborted: in each of these list wins.
  it.each([
    [{ list: true }, []],
    [{ list: true, http: 0 }, []],
    [{ http: 0 }, ["--list"]],
    [{}, ["--list", "--http", "0"]],
  ])("prints the list and exits 0 with the config's mcp block %j and flags %j", async (mcp, argv) => {
    const result = await runCaptured(["mcp", ...argv], { cwd: await fixtureRouterConfig("apifn-mcp-config-list-", "", mcp) });
    expectToolTable(result, 2);
    expect(result.stdout).toMatch(/^ {2}listUsers +GET \/users /m);
    expect(result.stdout).toMatch(/^ {2}getUser +GET \/users\/\{id\} /m);
    expect(result.stdout).toContain("Skipped operations (2):");
  }, 60_000);

  it("rejects malformed invocations with exit 2", async () => {
    const cases: Array<[string[], string]> = [
      [["router.ts", "--spec", "one-server.yml", "--list"], "Pass either [routerPath] or --spec, not both."],
      [["--list", "--frobnicate"], "Unknown option `--frobnicate`"],
      [["--list", "--header-env", "Authorization"], "--header-env expects <Header>=<ENV_VAR>"],
      [["--list", "--timeout", "soon", "--base-url", BASE], "--timeout must be an integer"],
      [["--list", "--http", "65536", "--base-url", BASE], "--http must be an integer from 0 to 65535"],
      [["--http", "-1", "--base-url", BASE], "--http must be an integer from 0 to 65535"],
      [["--http", "--base-url", BASE], "--http requires a value"],
      [["--http", "1", "--http", "2", "--base-url", BASE], "--http takes one value"],
      [["--list", "--timeout", "2147483648", "--base-url", BASE], "--timeout must be an integer from 1 to 2147483647"],
      // Only the environment's own variables count: Object.prototype.toString is not a value.
      [["--list", "--header-env", "X-Odd=toString", "--base-url", BASE], "Environment variable toString is not set"],
      [["--base-url", BASE], NO_MODE],
    ];
    for (const [argv, message] of cases) {
      expectUsageFailure(await runCaptured(["mcp", ...argv]), message, { argv });
    }
  }, 60_000);
});

/** Runs `argv` in process and expects exit 0 with the help of `usage` (its `$ apifn <command>` line). */
async function expectHelpOf(argv: string[], usage: string, label: Record<string, unknown> = {}) {
  const result = await runCaptured(argv, { captureConsole: true });
  expect({ ...label, code: result.code, usage: /\$ apifn (\S+)/.exec(result.stdout)?.[1] }).toEqual({ ...label, code: 0, usage });
  return result;
}

/** The boolean flags `apifn <command> --help` lists for a command, its global flags included. */
async function booleanFlags(command: string): Promise<string[]> {
  const { stdout: out } = await runCaptured([command, "--help"], { captureConsole: true });
  const options = out.slice(out.indexOf("Options:"));
  return options
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s{2,}/)[0])
    .filter((spec) => spec && !/[<[]/.test(spec))
    .flatMap((spec) => spec.split(/,\s*/));
}

describe("apifn mcp dispatch and process state", () => {
  it.each(["--help", "-h"])("lists the mcp command in root help (%s)", async (flag) => {
    const result = await runBin([flag]);
    expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining("mcp [routerPath]"), stderr: "" });
  });

  it("leaves an invocation a sibling command claims to that command, for every boolean flag it registers", async () => {
    for (const sibling of ["init", "test"]) {
      const flags = await booleanFlags(sibling);
      expect(flags).toEqual(expect.arrayContaining(["--verbose", "--no-color", "--help"]));
      if (sibling === "init") expect(flags).toEqual(expect.arrayContaining(["--force", "--yes"]));
      if (sibling === "test") expect(flags).toEqual(expect.arrayContaining(["--allow-scripts", "--bail"]));
      for (const flag of flags) {
        // cac runs the last command that claims argv; mcp, registered last, must not take it.
        await expectHelpOf([flag, sibling, "mcp", "--help"], sibling, { flag, sibling });
      }
    }
  });

  it("leaves an invocation the check pre-parser recognises to check", async () => {
    // mri would read -x as short flags, so cac's own trial parse claims only mcp here.
    const result = await expectHelpOf(["--config", "-x", "check", "mcp", "--help"], "check");
    expect(result.stdout).not.toContain("apifn mcp");
  });

  it("runs MCP help when mcp is the first operand", async () => {
    for (const argv of [["mcp"], ["--config", "apifn.config.ts", "mcp"], ["--verbose", "mcp"], ["--no-color", "mcp"], ["--noColor", "mcp"], ["--allow-mutations", "mcp"], ["--config", "-x", "mcp"], ["--list", "mcp"], ["--prefix", "-o", "mcp", "init"]]) {
      await expectHelpOf([...argv, "--help"], "mcp", { argv });
    }
  });

  it.each([
    [["mcp", "--http", "test-port", "--help"], "--http must be an integer from 0 to 65535"],
    [["mcp", "--timeout", "soon", "--help"], "--timeout must be an integer"],
    [["mcp", "--max-response-bytes", "0", "-h"], "--max-response-bytes must be an integer"],
    [["--unknown", "mcp", "--list"], "Unknown option `--unknown`"],
    [["--base-ulr", BASE, "mcp", "--list"], "Unknown option `--base-ulr`"],
    [["--allow-mutations", "mcp", "init", "--timeout", "0", "--help"], "--timeout must be an integer"],
    [["--noColor", "mcp", "init", "--timeout", "0", "--help"], "--timeout must be an integer"],
    [["--include-deprecated", "mcp", "generate", "--timeout", "bad", "--help"], "--timeout must be an integer"],
    [["--allow-mutations", "mcp", "check", "--timeout", "bad", "-h"], "--timeout must be an integer"],
    [["--prefix=", "mcp", "init", "--help"], "--prefix requires a value"],
    [["--http=", "mcp", "init", "--help"], "--http requires a value"],
    [["--allow-mutations=", "mcp", "init", "--help"], "--allow-mutations takes no value"],
    [["--typo", "mcp", "init", "--help"], "Unknown option `--typo`"],
    [["--allow-mutations", "--typo", "mcp", "init", "--help"], "Unknown option `--typo`"],
    [["--allow-mutations", "--typo", "mcp", "check", "--help"], "Unknown option `--typo`"],
    [["--typo", "mcp", "init", "--version"], "Unknown option `--typo`"],
    [["-o", "mcp", "generate", "--help"], "Unknown option `-o`"],
  ])("reports malformed MCP arguments before displaying help or version (%j)", async (argv, message) => {
    const result = await runBin(argv);
    expectUsageFailure(result, message);
    expect(result.stderr.trimEnd().split("\n")).toHaveLength(1);
  });

  it.each([
    ["--header-env", `Authorization=Bearer ${UPSTREAM_KEY}`],
    ["--header-env", UPSTREAM_KEY],
    [`--header-envs=Authorization=${UPSTREAM_KEY}`],
    ["router.ts", UPSTREAM_KEY],
    ["--timeout", UPSTREAM_KEY],
    ["--http", UPSTREAM_KEY],
  ])("never repeats a credential passed by mistake (%s)", async (...argv) => {
    const result = await runBin([...LIST_ARGV, ...argv]);
    expectUsageFailure(result, /--header-env expects|Unknown option `--header-envs`|at most one \[routerPath\], got 2|--(timeout|http) must be an integer/);
    expect(result.stderr).not.toContain(UPSTREAM_KEY);
  });

  it("treats a sibling command name after MCP as the router path", async () => {
    const result = await runBin(["--list", "mcp", "init"]);
    expectUsageFailure(result, /Cannot find module '[^']+[/\\]init'/);
  });

  it("leaves sibling commands whose option value is mcp to those commands", async () => {
    for (const [argv, usage] of [
      [["--output", "mcp", "generate"], "generate"],
      [["--env", "mcp", "test"], "test"],
    ] as const) {
      await expectHelpOf([...argv, "--help"], usage, { argv });
    }
    for (const argv of [["--output", "mcp", "generate", "./nope.ts"], ["--env", "mcp", "test", "./nope"]]) {
      const { stdout, stderr } = await runCaptured(argv, { captureConsole: true });
      expect({ argv, out: stdout + stderr }).toEqual({ argv, out: expect.not.stringMatching(/Unknown option|apifn mcp/) });
    }
  });

  it("leaves the console and process.stdout as they were", async () => {
    const unchanged = consoleState();
    const run = runCli(LIST_ARGV, {
      cwd: FIXTURE_DIR,
      stdout: () => {},
      stderr: () => unchanged("while loading"),
    });
    expect(await run).toBe(0);
    unchanged("after --list");
  }, 60_000);

});

describe("apifn mcp loader", () => {
  // Config source tail that keeps the loader alive and never finishes loading.
  const NEVER_LOADS = `setInterval(() => {}, 1000);\nawait new Promise(() => {});\nexport default {};\n`;
  // A config that prints the loader's pid, then never finishes loading.
  const PRINTS_PID_NEVER_LOADS = `console.error("loader-pid=" + process.pid);\n${NEVER_LOADS}`;
  // A config whose loader also ignores its closed IPC channel and SIGTERM.
  const STUBBORN_CONFIG =
    `process.removeAllListeners("disconnect");\nprocess.on("disconnect", () => {});\nprocess.on("SIGTERM", () => {});\n` + PRINTS_PID_NEVER_LOADS;

  const listIn = (cwd: string) => runCaptured(["mcp", "--list"], { cwd });
  /** runMcpCommand with LIST_ARGV in `cwd`. */
  const runLoaderList = (cwd: string, options: Omit<Parameters<typeof runMcpCommand>[0], "args" | "cwd">) =>
    runMcpCommand({ args: parseMcpArgv(LIST_ARGV), cwd, ...options });

  it("refuses an mcp block that is not plain data instead of using what it did not check", async () => {
    for (const [prefix, mcp] of [
      // An inherited field, which JSON over IPC would drop: the excluded operation would be served.
      ["apifn-mcp-inherited-", `Object.assign(Object.create({ exclude: ["listUsers"] }), { baseUrl: ${JSON.stringify(BASE)} })`],
      // An Array subclass that serializes as [] while validation saw the selector.
      ["apifn-mcp-subclass-", `{ baseUrl: ${JSON.stringify(BASE)}, exclude: new (class extends Array { toJSON() { return []; } })("listUsers") }`],
      // A non-enumerable credential header.
      [
        "apifn-mcp-hidden-headers-",
        `Object.defineProperty({ baseUrl: ${JSON.stringify(BASE)} }, "headers", { value: { "X-Upstream-Key": "APIFN_MCP_TEST_UNSET_KEY" }, enumerable: false })`,
      ],
      ["apifn-mcp-proxy-array-", `{ baseUrl: ${JSON.stringify(BASE)}, exclude: new Proxy([], {}) }`],
      ["apifn-mcp-map-headers-", `{ baseUrl: ${JSON.stringify(BASE)}, headers: Object.setPrototypeOf(new Map(), null) }`],
    ]) {
      const dir = await configDir(prefix, `export default { router: ${JSON.stringify(FIXTURE_ROUTER)}, mcp: ${mcp} };\n`);
      const result = await listIn(dir);
      expectUsageFailure(result, /mcp( must be a plain object|\.exclude must be a string\[\]|\.headers must be (a plain enumerable data property|an object))/, { prefix });
    }
  }, 60_000);

  it("stops a loader that ignores SIGTERM and never finishes loading when the command is aborted", async () => {
    const dir = await configDir("apifn-mcp-stubborn-", STUBBORN_CONFIG);
    const controller = new AbortController();
    const loader = stderrCapture(LOADER_PID);
    const run = runLoaderList(dir, { signal: controller.signal, writeStderr: loader.write });
    const pid = Number((await loader.seen)[1]);
    const abortedAt = Date.now();
    controller.abort();
    const outcome = await settleWithin(run, LOADER_KILL_GRACE_MS + 5_000);
    expect(outcome).toBe(0);
    // Windows ends the loader at SIGTERM itself, so the grace is waited for only elsewhere.
    if (process.platform !== "win32") expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(LOADER_KILL_GRACE_MS - 100);
    expectProcessGone(pid);
  }, 60_000);

  itWithSignals("stops a stubborn loader, then ends by the same signal, when the built binary gets SIGTERM, SIGINT or SIGHUP while loading", async () => {
    const dir = await configDir("apifn-mcp-stubborn-bin-", STUBBORN_CONFIG);
    for (const signal of STOP_SIGNALS) {
      const { child, output } = spawnBin(LIST_ARGV, { cwd: dir });
      const loaderPid = Number((await untilStderr(child, output, LOADER_PID))[1]);
      await expectEndsBySignal(child, signal, LOADER_KILL_GRACE_MS + 5_000);
      expectProcessGone(loaderPid);
    }
  }, 60_000);

  it("owns the process signals through the binary's owner only while mcp runs", async () => {
    const counts = () => STOP_SIGNALS.map((signal) => process.listenerCount(signal));
    const before = counts();
    let during: number[] = [];
    const code = await withSignalAbort((owner) =>
      runCli(LIST_ARGV, { ...owner, cwd: FIXTURE_DIR, stdout: () => (during = counts()), stderr: () => {} })
    );
    expect({ code, during, after: counts() }).toEqual({ code: 0, during: before.map((count) => count + 1), after: before });
  }, 30_000);

  it("takes the loader's tagged reply, not a message a user module sends first", async () => {
    const dir = await fixtureRouterConfig(
      "apifn-mcp-send-",
      `process.send?.({ ready: true });\nprocess.send?.({ type: "other", ok: false, error: "not the loader" });\n`
    );
    const result = await listIn(dir);
    expectToolTable(result, 2);
    expect(result.stderr).not.toContain("not the loader");
  }, 60_000);

  // Marker bytes the CLI and its fixtures never print, so the counts below are exact.
  const STDOUT_MARK = "~";
  const STDERR_MARK = "^";
  /** Config source that prints `size` marker bytes and an end line on each of its pipes at import. */
  const printBoth = (size: number, stderrSize = size) =>
    `process.stdout.write(${JSON.stringify(STDOUT_MARK)}.repeat(${size}) + "END-STDOUT\\n");\n` +
    `process.stderr.write(${JSON.stringify(STDERR_MARK)}.repeat(${stderrSize}) + "END-STDERR\\n");\n`;
  /** Every byte of both pipes reached this process's stderr, and none of it its stdout. */
  function expectForwarded(result: { stdout: string; stderr: string }, size: number, stderrSize = size) {
    const count = (mark: string) => result.stderr.split(mark).length - 1;
    expect({ stdout: count(STDOUT_MARK), stdoutEnd: result.stderr.includes("END-STDOUT"), stderr: count(STDERR_MARK), stderrEnd: result.stderr.includes("END-STDERR") }).toEqual({
      stdout: size,
      stdoutEnd: true,
      stderr: stderrSize,
      stderrEnd: true,
    });
    expect(result.stdout).not.toContain("END-");
  }

  // More than a pipe holds, so the loader still has output to deliver when the result arrives. The
  // fixture router's timer then writes to file descriptor 1 every 25 ms, as a logger would.
  it.each([
    ["before the loader exits", "", 0, ""],
    // Ended with the output not yet read: as by a user module's uncaught exception.
    ["when a user module ends the loader before it replies", "process.exit(3);\n", 2, "stopped before it finished (exit code 3)"],
  ])("forwards everything the user modules print %s", async (_when, end, code, message) => {
    const size = 4 * 1024 * 1024;
    const dir = await fixtureRouterConfig("apifn-mcp-flush-", `${printBoth(size)}${end}`);
    const result = await listIn(dir);
    expect({ code: result.code, message: result.stderr.includes(message) }).toEqual({ code, message: true });
    expectForwarded(result, size);
    expect(result.stderr).not.toContain("EAGAIN");
  }, 60_000);

  it("forwards raw loader bytes on the binary's stderr", async () => {
    const cwd = await fixtureRouterConfig(
      "apifn-mcp-bytes-",
      "process.stdout.write(Buffer.from([255, 128]));\nprocess.stderr.write(Buffer.from([254, 129]));\n",
    );
    const { child, output, closed } = spawnBin(LIST_ARGV, { cwd });
    const stderr: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    expect((await closed).code).toBe(0);
    for (const bytes of [[255, 128], [254, 129]]) {
      expect(Buffer.concat(stderr).includes(Buffer.from(bytes))).toBe(true);
    }
    expect(output.stdout).not.toContain("\uFFFD");
  }, 30_000);

  /** The binary with a loader that writes its pid to a file, then prints without end. */
  async function blockedStderr() {
    const cwd = await configDir(
      "apifn-mcp-blocked-stderr-",
      `import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});\n` +
        `writeFileSync("loader-writing", String(process.pid));\n` +
        `for (;;) await new Promise((resolve) => process.stderr.write("^".repeat(65536), () => setTimeout(resolve, 1)));\n`,
    );
    return { ...spawnBin(LIST_ARGV, { cwd }), cwd };
  }

  const outputModes = process.platform === "win32" ? ["list"] : ["list", "signal"];
  it.each(outputModes)("applies stderr backpressure during loader output (%s)", async (mode) => {
    const size = 16 * 1024 * 1024;
    const signaled = mode === "signal";
    const cwd = await fixtureRouterConfig(
      "apifn-mcp-slow-stderr-",
      `import { writeFileSync } from "node:fs";\n` +
        `writeFileSync("loader-writing", "");\n` +
        `await new Promise((resolve) => process.stderr.write("^".repeat(${size}), resolve));\n` +
        `writeFileSync("loader-flushed", "");\n`,
    );
    const { child, output, closed } = spawnBin(LIST_ARGV, { cwd });
    child.stderr.pause();
    try {
      await vi.waitFor(() => expect(existsSync(path.join(cwd, "loader-writing"))).toBe(true), { timeout: 10_000 });
      expect(await settleWithin(closed, 1_000)).toBe("still running");
      expect(existsSync(path.join(cwd, "loader-flushed"))).toBe(false);
      if (signaled) {
        expect(child.kill("SIGTERM")).toBe(true);
        expect(await settleWithin(closed, 800)).toBe("still running");
      }
    } finally {
      child.stderr.resume();
    }
    expect(await settleWithin(closed, 10_000)).toEqual(signaled ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
    const count = output.stderr.match(/\^+/g)?.reduce((total, run) => total + run.length, 0) ?? 0;
    if (signaled) {
      expect(count).toBeGreaterThan(0);
      expect(output.stdout).toBe("");
    } else {
      expect(count).toBe(size);
      expect(existsSync(path.join(cwd, "loader-flushed"))).toBe(true);
    }
    expect(output.stdout).not.toContain("^");
  }, 30_000);

  itWithSignals("ends by the signal after the two-second drain when stderr stays blocked", async () => {
    const { child, cwd } = await blockedStderr();
    child.stderr.pause();
    await vi.waitFor(() => expect(existsSync(path.join(cwd, "loader-writing"))).toBe(true), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expectEndsBySignal(child, "SIGTERM", 4_000);
  }, 30_000);

  it("exits 2, leaving no loader behind, when the reader of the binary's stderr closes it", async () => {
    const { child, cwd } = await blockedStderr();
    const exited = exitOf(child);
    await vi.waitFor(() => expect(existsSync(path.join(cwd, "loader-writing"))).toBe(true), { timeout: 10_000 });
    child.stderr.destroy();
    expect(await settleWithin(exited, LOADER_KILL_GRACE_MS + 5_000)).toEqual({ code: 2, signal: null });
    expectProcessGone(Number(await readFile(path.join(cwd, "loader-writing"), "utf8")));
  }, 30_000);

  it.each([
    [["mcp"]],
    [["mcp", "--typo"]],
    [["mcp", "--timeout", "bad"]],
  ])("exits 2 when its own error cannot be written because stderr is closed (%j)", async (args) => {
    // No config, so nothing is printed before it: the error is the first write to the closed pipe.
    const { child } = spawnBin(args, { cwd: await tempDir("apifn-mcp-closed-stderr-") });
    child.stderr.destroy();
    expect(await exitOf(child)).toEqual({ code: 2, signal: null });
  }, 30_000);

  itWithSignals("still ends by the signal when stderr is closed during the drain", async () => {
    const { child, cwd } = await blockedStderr();
    child.stderr.pause();
    await vi.waitFor(() => expect(existsSync(path.join(cwd, "loader-writing"))).toBe(true), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const exited = exitOf(child);
    child.kill("SIGINT");
    // Past the loader's kill grace, inside the two-second drain.
    await new Promise((resolve) => setTimeout(resolve, LOADER_KILL_GRACE_MS + 500));
    child.stderr.destroy();
    expect(await settleWithin(exited, 5_000)).toEqual({ code: null, signal: "SIGINT" });
  }, 30_000);

  // Past the 5.5 s loader exit cap everything is queued in the binary and the run has settled.
  it.each([
    ["until past the exit cap", 7_000, false],
    ...(process.platform === "win32" ? [] : [["until a signal", 300, true], ["until a signal past the exit cap", 7_000, true]] as const),
  ] as const)("forwards both loader pipes when stderr stays paused after the loader exits (%s)", async (_name, pausedMs, signaled) => {
    // Fills the binary's stderr before it starts, so what the loader prints stays undelivered whatever
    // the socket holds. Opening process.stderr makes the descriptor non-blocking: a full one throws.
    // The paused reader here still takes one buffer's worth, so fill until the socket stays full.
    const fill = `import { writeSync } from "node:fs";
      process.stderr;
      const idle = new Int32Array(new SharedArrayBuffer(4));
      for (let wrote = true; wrote; Atomics.wait(idle, 0, 0, 200)) {
        wrote = false;
        for (const size of [1024, 1]) try { for (;;) { writeSync(2, ".".repeat(size)); wrote = true; } } catch {}
      }`;
    const nodeArgs = process.platform === "win32" ? [] : ["--import", `data:text/javascript,${encodeURIComponent(fill)}`];
    // Enough to pause the binary's reads, and little enough for its stream buffers alone, whose size
    // depends on the Node version, to let the loader exit while nothing is read.
    const buffer = getDefaultHighWaterMark(false);
    const first = process.platform === "win32" ? 200_000 : Math.floor(buffer * 1.25);
    const tail = Math.floor(buffer / 2);
    const cwd = await configDir(
      "apifn-mcp-exited-loader-",
      `import { writeFileSync } from "node:fs";\n` +
        `process.on("exit", () => writeFileSync("loader-exit", ""));\n` +
        `process.stderr.write(${JSON.stringify(STDERR_MARK)}.repeat(${first}));\n${printBoth(tail)}` +
        `export default { mcp: { spec: ${JSON.stringify(ONE_SERVER_SPEC)} } };\n`,
    );
    const { child, output, closed } = spawnBin(LIST_ARGV, { cwd, nodeArgs });
    const exited = exitOf(child);
    child.stderr.pause();
    try {
      await vi.waitFor(() => expect(existsSync(path.join(cwd, "loader-exit"))).toBe(true), { timeout: 10_000 });
      expect(await settleWithin(exited, pausedMs)).toBe("still running");
      if (signaled) {
        // The reader resumes within the two-second drain.
        child.kill("SIGTERM");
        expect(await settleWithin(exited, 1_000)).toBe("still running");
      }
    } finally {
      child.stderr.resume();
    }
    expect(await closed).toEqual(signaled ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null });
    expectForwarded(output, tail, first + tail);
  }, 30_000);

  it("forwards everything the loader wrote when this process stops reading for longer than the loader's flush wait", async () => {
    // More than a pipe holds, so the loader still has output queued when it is ready to exit.
    const size = 1024 * 1024;
    const dir = await configDir(
      "apifn-mcp-busy-",
      `process.stderr.write("FIRST\\n");\n${printBoth(size)}` +
        // A spec, not the fixture router, whose timer keeps writing: only the counted output is
        // pending when the loader is ready to exit.
        `export default { mcp: { spec: ${JSON.stringify(ONE_SERVER_SPEC)} } };\n`
    );
    let blocked = false;
    const { code, stdout, stderr } = await runCaptured(["mcp", "--list"], {
      cwd: dir,
      onStderr: (text) => {
        if (!blocked && text.includes("FIRST")) {
          // Stop reading for longer than the loader's flush and pipe idle timers.
          blocked = true;
          const until = Date.now() + 8_000;
          while (Date.now() < until);
        }
      },
    });
    expect({ code, tail: code === 0 ? "" : stderr.replace(/[~^]{100,}/g, "<run>").slice(-600) }).toEqual({ code: 0, tail: "" });
    expectForwarded({ stdout, stderr }, size);
  }, 60_000);

  it.each([
    ["idle", "setTimeout(() => {}, 20000)"],
    ["active", 'const timer = setInterval(() => process.stdout.write("."), 100); process.stdout.on("error", () => clearInterval(timer)); setTimeout(() => clearInterval(timer), 20000)'],
  ])("releases pipes held open by an %s descendant after forwarding loader output", async (_mode, holderScript) => {
    const size = 200_000;
    const dir = await fixtureRouterConfig(
      "apifn-mcp-grandchild-",
      `import { spawn } from "node:child_process";\n` +
        `const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderScript)}], { stdio: ["ignore", "inherit", "inherit"], detached: true });\n` +
        `holder.unref();\nconsole.error("holder-pid=" + holder.pid);\n${printBoth(size)}`
    );
    const { child, output, closed } = spawnBin(LIST_ARGV, { cwd: dir });
    const [, pid] = await untilStderr(child, output, /holder-pid=(\d+)\r?\n/);
    const holder = Number(pid);
    try {
      const result = await settleWithin(closed, 8_000);
      expect(result).toEqual({ code: 0, signal: null });
      expectToolTable({ code: 0, ...output }, 2);
      expectForwarded(output, size);
      expect(() => process.kill(holder, 0)).not.toThrow();
    } finally {
      process.kill(holder);
    }
  }, 30_000);

  it("fails with exit 2, leaving no loader behind, when writeStderr throws", async () => {
    // The loader prints its pid and then never finishes loading, so only the command can end it.
    const dir = await configDir("apifn-mcp-sink-closed-", PRINTS_PID_NEVER_LOADS);
    const loader = stderrCapture(LOADER_PID, () => {
      throw new Error("stderr sink closed");
    });
    const code = await runLoaderList(dir, { writeStdout: () => {}, writeStderr: loader.write });
    const pid = Number(loader.match?.[1] ?? 0);
    expect({ code, pid: pid > 0 }).toEqual({ code: 2, pid: true });
    expectProcessGone(pid);
  }, 60_000);

  it("exits when the command goes away while user code is still loading", async () => {
    const dir = await configDir("apifn-mcp-orphan-", `console.log("config loading");\n${NEVER_LOADS}`);
    const loader = spawn(process.execPath, [path.join(BUILD_DIR, "mcp-loader.js")], { cwd: dir, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(loader);
    const exited = exitOf(loader);
    loader.send({ cwd: dir });
    await new Promise<void>((resolve) => loader.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("config loading") && resolve()));
    // The IPC channel closes as it does when the command is killed.
    loader.disconnect();
    const outcome = await settleWithin(exited, 5_000);
    expect(outcome).not.toBe("still running");
  }, 60_000);

  it("accepts only plain data in the loaded document, naming the path of anything else", () => {
    const shared = { type: "string" };
    // undefined values (the generator's own optional fields) and shared values cross unchanged.
    expect(() => assertPlainData({ a: shared, b: [shared, null, 1, true, "x"], c: undefined, d: Object.create(null) })).not.toThrow();
    const holey: unknown[] = [];
    holey[1] = "x";
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const [value, message] of [
      [{ security: [new Map([["keyAuth", []]])] }, "$.security[0] is a Map, not a plain object"],
      [{ tags: new Set(["a"]) }, "$.tags is a Set"],
      [{ paths: { "/x": { when: new Date(0) } } }, '$.paths["/x"].when is a Date'],
      [{ a: new (class Requirement {})() }, "$.a is a Requirement"],
      [{ a: new (class List extends Array {})() }, "$.a is a List, not a plain array"],
      [Object.defineProperty({}, "a", { get: () => 1, enumerable: true }), "$.a is an accessor"],
      [Object.defineProperty({}, "a", { value: 1, enumerable: false }), "$.a is not enumerable"],
      [{ [Symbol("s")]: 1 }, "$ has a symbol key"],
      [{ n: Number.NaN }, "$.n is NaN, not a finite number"],
      [{ n: Infinity }, "$.n is Infinity"],
      [{ n: 1n }, "$.n is bigint, not JSON data"],
      [{ f: () => 1 }, "$.f is function"],
      [{ h: holey }, "$.h is an array with holes"],
      [{ e: Object.assign(["a"], { extra: 1 }) }, "$.e is an array with holes or extra properties"],
      [cyclic, "$.self refers back"],
    ] as const) {
      expect(() => assertPlainData(value)).toThrow(message);
    }
  });

  it("checks shared objects once and still reports the first invalid path", () => {
    let shared: object = { type: "string" };
    for (let depth = 0; depth < 40; depth++) shared = { a: shared, b: shared };
    const ownKeys = Reflect.ownKeys;
    let visits = 0;
    const spy = vi.spyOn(Reflect, "ownKeys").mockImplementation((object) => {
      if (++visits > 41) throw new Error("Revisited a shared object");
      return ownKeys(object);
    });
    try {
      assertPlainData(shared);
    } finally {
      spy.mockRestore();
    }

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => assertPlainData({ a: cyclic, b: cyclic })).toThrow("$.a.self refers back to an object that contains it");
    const invalid = { count: NaN };
    expect(() => assertPlainData({ a: invalid, b: invalid })).toThrow("$.a.count is NaN, not a finite number");
  });

  it("fails a document the IPC channel would change instead of listing what it became", async () => {
    const spec = (security: string) =>
      `openapi: 3.1.0\ninfo: { title: Omap API, version: 1.0.0 }\nservers: [{ url: "https://api.example.test" }]\n` +
      `components: { securitySchemes: { keyAuth: { type: apiKey, in: header, name: X-Key } } }\n${security}` +
      `paths:\n  /secret:\n    get:\n      operationId: getSecret\n      responses: { "200": { description: Secret } }\n`;
    const dir = await tempDir("apifn-mcp-omap-");
    await writeFile(path.join(dir, "omap.yml"), spec("security:\n  - !!omap [ { keyAuth: [] } ]\n"));
    await writeFile(path.join(dir, "plain.yml"), spec("security:\n  - { keyAuth: [] }\n"));
    const listed = await runCaptured(["mcp", "--spec", "plain.yml", "--list"], { cwd: dir });
    expectToolTable(listed, 1);
    expect(listed.stdout).toMatch(/^ {2}getSecret/m);
    // A !!omap requirement is a Map, which JSON over IPC turned into {} (anonymous): exit 2.
    const omapList = await runCaptured(["mcp", "--spec", "omap.yml", "--list"], { cwd: dir });
    expectUsageFailure(omapList, "omap.yml is not plain data: $.security[0] is a Map, not a plain object");
  }, 60_000);

  it("refuses route or config security the generator would drop or rewrite instead of serving the operation as anonymous", async () => {
    const dir = await tempDir("apifn-mcp-route-security-");
    const secretRoute = (security: string) => route("/secret", `{ operationId: "getSecret", security: ${security}, responses: { 200: { description: "Secret" } } }`);
    const router = (security: string) => routerModule("", secretRoute(security));
    // A router whose /secret route's meta is the `meta` constant the prelude defines.
    const metaRouter = (prelude: string) => routerModule(prelude, route("/secret", "meta"));
    // The generator copies only a truthy length (an object has none) and turns a Map into {}.
    const securityRouters: ReadonlyArray<readonly [string, string, string?]> = [
      ["valid.ts", `[{ keyAuth: [] }]`],
      ["object.ts", `{ keyAuth: [] }`, "security must be a list of security requirements"],
      ["map.ts", `[new Map([["keyAuth", []]])]`, "security[0] is a Map, not a plain object"],
      ["undefined-scopes.ts", `[{ keyAuth: undefined }]`, "security[0].keyAuth must be a list of scope strings"],
      ["too-many-entries.ts", `Array(100).fill({ keyAuth: Array(100).fill("read") })`, "security exceeds 10000 expanded entries"],
      ["null-map.ts", `[Object.setPrototypeOf(new Map([["keyAuth", []]]), null)]`, "security[0] is a Map, not plain data"],
    ];
    for (const [file, security] of securityRouters) {
      await writeFile(path.join(dir, file), router(security));
    }
    // Router code may run while the document is generated (a getter inside a response, say), never
    // while the routes are read: a getter, a Proxy or an inherited field on a route or its meta fails.
    const lateDescription = (effect: string, label: string) => `{ 200: { get description() { ${effect}; return "${label}"; } } }`;
    // A response adds security while the document is built, to its own route or to an earlier one.
    const lateRouters = [false, true].flatMap((ownUndefined) => {
      const suffix = ownUndefined ? "-undefined" : "";
      return [
        [`late${suffix}.ts`, metaRouter(
          `const meta = { operationId: "getSecret", ${ownUndefined ? "security: undefined, " : ""}responses: ${lateDescription("meta.security = [{ keyAuth: [] }]", "Secret")} };\n`,
        ), "GET /secret"],
        [`late-array${suffix}.ts`, routerModule(
          `const first = [];\n${ownUndefined ? "first.security = undefined;\n" : ""}const later = { operationId: "getB", responses: ${lateDescription("first.security = [{ keyAuth: [] }]", "B")} };\n`,
          route("/a", "first"),
          route("/b", "later"),
        ), "GET /a"],
      ];
    }).map(([file, source, methodPath]) =>
      [file, source, `Route ${methodPath}: its meta gained security while the document was built`]);
    // Security already declared, then replaced or changed in place, is compared with what was checked.
    for (const [file, declared, effect] of [
      ["late-empty.ts", "[]", "meta.security = [{ keyAuth: [] }]"],
      ["late-empty-push.ts", "[]", "meta.security.push({ keyAuth: [] })"],
      ["late-optional.ts", "[{}]", "meta.security[0].keyAuth = []"],
      ["late-second-scheme.ts", "[{ keyAuth: [] }]", "meta.security[0].otherAuth = []"],
    ]) {
      lateRouters.push([
        file,
        metaRouter(`const meta = { operationId: "getSecret", security: ${declared}, responses: ${lateDescription(effect, "Secret")} };\n`),
        "Route GET /secret: its meta gained security while the document was built",
      ]);
    }
    const securedMeta = `{ security: [{ keyAuth: [] }] }`;
    const replacements = [
      ["late-replace-meta.ts", `first.meta = ${securedMeta}`],
      ["late-replace-route.ts", `routes[0] = ${route("/a", securedMeta)}`],
    ];
    for (const [file, replacement] of replacements) {
      const later = `{ operationId: "getB", responses: ${lateDescription(replacement, "B")} }`;
      lateRouters.push([file,
        `const first = ${route("/a", "{}")};\nconst routes = [first, ${route("/b", later)}];\n` +
        `export default { getRoutes: () => routes };\n`,
        "Route GET /a: its route or meta was replaced while the document was built",
      ]);
    }
    for (const [file, source] of lateRouters) await writeFile(path.join(dir, file), source);
    const openRouters = [["unchanged-undefined.ts", "undefined"], ["unchanged-empty.ts", "[]"], ["unchanged-optional.ts", "[{}]"]];
    for (const [file, security] of openRouters) await writeFile(path.join(dir, file), router(security));
    // A checked meta whose response removes its security while the document is built: served as checked.
    await writeFile(
      path.join(dir, "late-delete.ts"),
      metaRouter(`const meta = { operationId: "getSecret", security: [{ keyAuth: [] }], responses: ${lateDescription("delete meta.security", "Secret")} };\n`)
    );
    // Router code inside the document runs once: checking the generated security reads no response again.
    await writeFile(
      path.join(dir, "read-once.ts"),
      metaRouter(`let reads = 0;\nconst meta = { operationId: "getSecret", security: [{ keyAuth: [] }], responses: ${lateDescription('if (++reads > 1) throw new Error("read twice")', "Secret")} };\n`)
    );
    const proxyPrototype = `const trap = () => { throw new Error("Proxy trap ran"); };\n` +
      `const prototype = new Proxy({}, { getOwnPropertyDescriptor: trap, getPrototypeOf: trap });\n`;
    const accessorRouters: Array<[string, string, string]> = [
      [
        "responses-getter.ts",
        metaRouter(`const meta = { operationId: "getSecret", security: [{ keyAuth: [] }], get responses() { delete meta.security; return { 200: { description: "Secret" } }; } };\n`),
        "Route GET /secret: meta: responses is a getter or setter; use a data property",
      ],
      [
        "cross-route.ts",
        routerModule(
          `const a = { operationId: "getA", security: [{ keyAuth: [] }], responses: { 200: { description: "A" } } };\n` +
            `const b = { operationId: "getB", get responses() { delete a.security; return { 200: { description: "B" } }; } };\n`,
          route("/a", "a"),
          route("/b", "b")
        ),
        "Route GET /b: meta: responses is a getter or setter",
      ],
      [
        "inherited.ts",
        metaRouter(`const meta = Object.assign(Object.create({ security: [{ keyAuth: [] }] }), { operationId: "getSecret" });\n`),
        "Route GET /secret: meta: security is inherited; declare it on the object itself",
      ],
      [
        "proxy-prototype.ts",
        metaRouter(`const meta = Object.setPrototypeOf({ operationId: "getSecret" }, new Proxy({}, {}));\n`),
        "Route GET /secret: meta inherits from a Proxy",
      ],
      [
        "route-proxy-prototype.ts",
        routerModule(proxyPrototype, `Object.setPrototypeOf(${route("/secret", `{ operationId: "getSecret" }`)}, prototype)`),
        "getRoutes()[0] inherits from a Proxy",
      ],
      [
        "complete-meta-proxy-prototype.ts",
        metaRouter(`${proxyPrototype}const meta = Object.create(prototype, Object.getOwnPropertyDescriptors({
          body: undefined, query: undefined, params: undefined, responses: undefined, summary: undefined,
          operationId: "getSecret", tags: undefined, description: undefined, deprecated: undefined,
          headers: undefined, security: undefined,
        }));\n`),
        "Route GET /secret: meta inherits from a Proxy",
      ],
      [
        "route-getter.ts",
        `export default { getRoutes: () => [{ method: "GET", path: "/secret", get meta() { return { operationId: "getSecret" }; } }] };\n`,
        "getRoutes()[0]: meta is a getter or setter",
      ],
      [
        "own-iterator.ts",
        `const routes = [${route("/secret", `{ operationId: "getSecret" }`)}];\nroutes[Symbol.iterator] = function* () { yield { ...routes[0], meta: { operationId: "getSecret", security: [{ keyAuth: [] }] } }; };\nexport default { getRoutes: () => routes };\n`,
        "The router's getRoutes() must return a plain array",
      ],
      [
        "iterable.ts",
        `export default { getRoutes: () => new Set([${route("/secret", `{ operationId: "getSecret" }`)}]) };\n`,
        "The router's getRoutes() must return a plain array",
      ],
    ];
    for (const [file, source] of accessorRouters) await writeFile(path.join(dir, file), source);
    // A router that answers differently on a later read: the document is built from the checked first read.
    const secured = secretRoute(`[{ keyAuth: [] }]`);
    await writeFile(path.join(dir, "reread.ts"), `let reads = 0;\nexport default { getRoutes: () => (reads++ === 0 ? [${secured}] : [{ ...${secured}, meta: { operationId: "getSecret", responses: { 200: { description: "Secret" } } } }]) };\n`);
    await writeFile(
      path.join(dir, "getter.ts"),
      routerModule(
        "let reads = 0;\n",
        route("/secret", `{ operationId: "getSecret", get security() { return reads++ === 0 ? [{ keyAuth: [] }] : undefined; }, responses: { 200: { description: "Secret" } } }`)
      )
    );
    // The introspector reads a descriptor only from a non-array object, so an array or function
    // meta would lose its security.
    for (const [file, target] of [["array-meta.ts", "[]"], ["function-meta.ts", "() => {}"]]) {
      await writeFile(path.join(dir, file), metaRouter(`const meta = Object.assign(${target}, { operationId: "getSecret", security: [{ keyAuth: [] }] });\n`));
    }
    // The router generator never applies config openapi.security: even the valid shape would vanish.
    const configured = await configDir("apifn-mcp-config-security-", `export default { openapi: { security: [{ keyAuth: [] }] } };\n`);
    const configuredObject = await configDir("apifn-mcp-config-security-object-", `export default { openapi: { security: { keyAuth: [] } } };\n`);

    // A well-formed requirement reaches mcpFn as written: it names a scheme the router's document
    // does not define, so mcpFn skips the operation rather than serving it as anonymous.
    const wellFormed = securityRouters.filter(([, , message]) => message === undefined).map(([file]) => file);
    for (const file of [...wellFormed, "reread.ts", "late-delete.ts", "read-once.ts"]) {
      const valid = await runCaptured(["mcp", file, "--base-url", BASE, "--list"], { cwd: dir });
      expectToolTable(valid, 0, { file });
      expect(valid.stdout).toMatch(/GET \/secret \(getSecret\): \[unsupported-by-executor\] the security scheme "keyAuth"/);
    }
    for (const [file] of openRouters) {
      expectToolTable(await runCaptured(["mcp", file, "--base-url", BASE, "--list"], { cwd: dir }), 1, { file });
    }

    for (const [argv, cwd, message] of [
      ...securityRouters.flatMap(([file, , message]) =>
        message === undefined ? [] : [[["mcp", file], dir, `Route GET /secret (getSecret): ${message}`] as const]
      ),
      [["mcp", "getter.ts"], dir, "Route GET /secret: meta: security is a getter or setter"],
      ...accessorRouters.map(([file, , message]) => [["mcp", file], dir, message] as const),
      ...lateRouters.map(([file, , message]) => [["mcp", file], dir, message] as const),
      [["mcp", "array-meta.ts"], dir, "Route GET /secret (getSecret): meta is an array, so its security is not read"],
      [["mcp", "function-meta.ts"], dir, "Route GET /secret (getSecret): meta is a function, so its security is not read"],
      [["mcp", path.join(dir, "valid.ts")], configured, "Config field openapi.security is not applied to router documents"],
      [["mcp", path.join(dir, "valid.ts")], configuredObject, "Config field openapi.security is not applied to router documents"],
    ] as const) {
      const listed = await runCaptured([...argv, "--base-url", BASE, "--list"], { cwd });
      expectUsageFailure(listed, message, { argv });
    }
  }, 90_000);

  it("forwards what a user module wrote to a stream it left corked", async () => {
    const cwd = await fixtureRouterConfig("apifn-mcp-corked-", `process.stdout.cork();\nprocess.stdout.cork();\nprocess.stdout.write("corked output\\n");\n`);
    const result = await runBin(["mcp", "--list"], { cwd });
    expectToolTable(result, 2);
    expect(result.stderr).toContain("corked output\n");
  }, 30_000);

  it("reports a trial parse cac throws on through the guarded parse, not a rejection", async () => {
    const result = await runCaptured(["--no-_", "mcp"]);
    expect(result.code).not.toBe(0);
  });
});
