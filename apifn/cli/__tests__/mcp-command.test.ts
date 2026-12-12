/**
 * `apifn mcp`: the built CLI serves a fixture router (or spec) over stdio and Streamable HTTP
 * against a local node:http fixture API.
 */
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { build } from "tsup";
import { Duplex, PassThrough, Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMcpFnClient, streamableHttpTarget, type McpFnClient } from "@mcpfn/client";
import { stdioTarget } from "@mcpfn/client/stdio";
import { isOwnHost, LineTransport, LOADER_KILL_GRACE_MS, MAX_STDIO_FRAME, ownHosts, runMcpCommand, STDIN_EOF_LOAD_GRACE_MS, waitForShutdown } from "../src/commands/mcp.js";
import { parseMcpArgv } from "../src/commands/mcp-args.js";
import { assertPlainData } from "../src/commands/mcp-plain-data.js";
import { runCli } from "../src/index.js";
import { withSignalAbort } from "../src/signals.js";
import { tempDir } from "./temp-dirs.js";

const PACKAGE_DIR = path.join(import.meta.dirname, "..");
const FIXTURE_DIR = path.join(import.meta.dirname, "fixtures", "mcp");
// Inside the package (and gitignored) so the build's external imports resolve from node_modules.
const BUILD_DIR = path.join(PACKAGE_DIR, ".cache", "mcp-test-build");
const BIN = path.join(BUILD_DIR, "bin.js");
// Obviously fake upstream credential; it must never reach a tool result.
const UPSTREAM_KEY = "test-upstream-key";
const KEY_ENV = "APIFN_MCP_TEST_KEY";

interface Received {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

let api: Server;
let apiUrl: string;
const received: Received[] = [];
const clients: McpFnClient[] = [];
const children: Array<ReturnType<typeof spawn>> = [];

function sendJson(res: import("node:http").ServerResponse, status: number, value: unknown): void {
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
  });
  api = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const url = req.url ?? "";
      if (req.method === "GET" && url.startsWith("/users/")) sendJson(res, 200, { id: url.slice(7), name: "Ada" });
      // Echoes the operator header, which the result must withhold.
      else if (req.method === "GET" && url.startsWith("/users")) sendJson(res, 200, { echoed: req.headers["x-upstream-key"] });
      else if (req.method === "POST" && url === "/users") sendJson(res, 201, { id: "2", name: JSON.parse(body).name });
      else if (url === "/ping") sendJson(res, 200, { pong: true });
      else sendJson(res, 404, { error: "not found" });
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const address = api.address() as { port: number };
  apiUrl = `http://127.0.0.1:${address.port}`;
}, 60_000);

afterEach(async () => {
  received.length = 0;
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});

afterAll(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

function childEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  delete env[KEY_ENV];
  return { ...env, NO_COLOR: "1", ...extra };
}

async function stdioClient(args: string[], cwd = FIXTURE_DIR): Promise<McpFnClient> {
  const client = createMcpFnClient({
    target: stdioTarget({ command: process.execPath, args: [BIN, "mcp", ...args], cwd, env: childEnv({ [KEY_ENV]: UPSTREAM_KEY }), stderr: "pipe" }),
  });
  clients.push(client);
  await client.connect();
  return client;
}

/** Runs the built CLI to completion. */
function runBin(args: string[], options: { cwd?: string; env?: Record<string, string> } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    // stdin from /dev/null: setup errors are still reported while it has ended.
    const child = spawn(process.execPath, [BIN, ...args], { cwd: options.cwd ?? FIXTURE_DIR, env: options.env ?? childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const toolNames = async (client: McpFnClient) => (await client.tools.listAll()).map((tool) => tool.name).sort();

describe("apifn mcp over stdio (built CLI)", () => {
  it("lists only safe operations by default and calls one with the --header-env header", async () => {
    const client = await stdioClient(["--base-url", apiUrl, "--header-env", `X-Upstream-Key=${KEY_ENV}`]);
    expect(await toolNames(client)).toEqual(["getUser", "listUsers"]);

    const result = await client.tools.call("getUser", { path: { id: "42" } });
    expect(result.structuredContent).toEqual({ id: "42", name: "Ada" });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: "GET", url: "/users/42" });
    expect(received[0].headers["x-upstream-key"]).toBe(UPSTREAM_KEY);
    expect(JSON.stringify(result)).not.toContain(UPSTREAM_KEY);

    // An upstream that echoes the header back: the value still never reaches the client.
    const echoed = await client.tools.call("listUsers", {});
    expect(received[1].headers["x-upstream-key"]).toBe(UPSTREAM_KEY);
    expect(JSON.stringify(echoed)).not.toContain(UPSTREAM_KEY);
  }, 30_000);

  it("serves a router's secured route through the mcp block's securitySchemes, sending the --header-env header", async () => {
    const dir = await tempDir("apifn-mcp-schemes-");
    await writeFile(
      path.join(dir, "router.ts"),
      `export default { getRoutes: () => [{ method: "GET", path: "/users", handler: async () => Response.json({}), ` +
        `meta: { operationId: "listUsers", security: [{ keyAuth: [] }], responses: { 200: { description: "Users" } } } }] };\n`
    );
    await writeFile(
      path.join(dir, "apifn.config.ts"),
      `export default { router: "./router.ts", mcp: { securitySchemes: { keyAuth: { type: "apiKey", in: "header", name: "X-Upstream-Key" } } } };\n`
    );
    const client = await stdioClient(["--base-url", apiUrl, "--header-env", `X-Upstream-Key=${KEY_ENV}`], dir);
    expect(await toolNames(client)).toEqual(["listUsers"]);
    const result = await client.tools.call("listUsers", {});
    expect(received[0].headers["x-upstream-key"]).toBe(UPSTREAM_KEY);
    expect(JSON.stringify(result)).not.toContain(UPSTREAM_KEY);
    // A scheme the block does not declare still does not resolve, so its route is skipped.
    await writeFile(path.join(dir, "apifn.config.ts"), `export default { router: "./router.ts", mcp: { securitySchemes: {} } };\n`);
    const listed = await runBin(["mcp", "--base-url", apiUrl, "--list"], { cwd: dir });
    expect(listed.stdout).toMatch(/^Tools \(0\):\n[\s\S]*\[unsupported-by-executor\] the security scheme "keyAuth"/);
    // A spec declares its own components.securitySchemes: the block's field is refused, not ignored.
    await writeFile(path.join(dir, "apifn.config.ts"), `export default { mcp: { spec: ${JSON.stringify(path.join(FIXTURE_DIR, "one-server.yml"))}, securitySchemes: {} } };\n`);
    const spec = await runBin(["mcp", "--list"], { cwd: dir });
    expect({ code: spec.code, stdout: spec.stdout }).toEqual({ code: 2, stdout: "" });
    expect(spec.stderr).toContain("mcp.securitySchemes applies only to router documents");
  }, 60_000);

  it("exposes and calls mutations only with --allow-mutations", async () => {
    const client = await stdioClient(["--base-url", apiUrl, "--allow-mutations"]);
    expect(await toolNames(client)).toEqual(["createUser", "getUser", "listUsers"]);
    const result = await client.tools.call("createUser", { body: { name: "Grace" } });
    expect(result.structuredContent).toEqual({ id: "2", name: "Grace" });
    expect(received[0]).toMatchObject({ method: "POST", url: "/users", body: JSON.stringify({ name: "Grace" }) });
  }, 30_000);

  it("uses the spec's single servers entry, with its variable defaults, as the base URL", async () => {
    const dir = await tempDir("apifn-mcp-spec-");
    const port = new URL(apiUrl).port;
    await writeFile(
      path.join(dir, "openapi.json"),
      JSON.stringify({
        openapi: "3.1.0",
        info: { title: "Spec API", version: "0.9.0" },
        servers: [{ url: `{scheme}://127.0.0.1:${port}`, variables: { scheme: { default: "http" } } }],
        paths: { "/ping": { get: { operationId: "ping", responses: { 200: { description: "Pong" } } } } },
      })
    );
    const client = await stdioClient(["--spec", "openapi.json"], dir);
    expect(client.getServerVersion()).toMatchObject({ name: "Spec API", version: "0.9.0" });
    await client.tools.call("ping", {});
    expect(received[0]).toMatchObject({ method: "GET", url: "/ping" });
  }, 30_000);

  it("writes nothing but protocol messages to stdout, reports skips on stderr and exits when stdin ends", async () => {
    const child = spawn(process.execPath, [BIN, "mcp", "--base-url", apiUrl], { cwd: FIXTURE_DIR, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const listed = new Promise<void>((resolve) => {
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes('"id":2')) resolve();
      });
    });
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    await listed;
    // Long enough for several ticks of the router's open timer, had it kept running.
    await new Promise((resolve) => setTimeout(resolve, 150));
    child.stdin.end();
    // The router's timer is still open where it was loaded; the server exits on stdin end regardless.
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));

    expect(code).toBe(0);
    const messages = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages.every((message) => message.jsonrpc === "2.0")).toBe(true);
    expect(messages[0]).toMatchObject({ id: 1, result: { serverInfo: { name: "Fixture API", version: "2.3.4" } } });
    // The config module and the router write at import (console.log, console.dir,
    // process.stdout.write and file descriptor 1): stderr only.
    for (const line of ["fixture config loaded", "fixture config banner", "fixture config fd1", "fixture router loaded", "router dir", "fixture router banner", "fixture router fd1"]) {
      expect(stdout).not.toContain(line);
      expect(stderr).toContain(line);
    }
    expect(stdout).not.toContain("fixture router tick");
    // The timer stopped with loading: no tick reached stderr after the server started serving.
    expect(stderr.slice(stderr.indexOf("Skipped operations"))).not.toContain("fixture router tick");
    expect(stderr).toContain("Skipped operations (2):");
    expect(stderr).toContain("POST /users (createUser): [mutation-not-allowed]");
  }, 30_000);
});

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port, timeout: 2_000 });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

describe("apifn mcp --http (built CLI)", () => {
  it("serves Streamable HTTP on 127.0.0.1 only", async () => {
    const child = spawn(process.execPath, [BIN, "mcp", "--base-url", apiUrl, "--http", "0"], { cwd: FIXTURE_DIR, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const url = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = /listening on (http:\/\/\S+)/.exec(stderr);
        if (match) resolve(match[1]);
      });
      child.once("close", () => reject(new Error(`exited before listening: ${stderr}`)));
    });
    const endpoint = new URL(url);
    expect(endpoint.hostname).toBe("127.0.0.1");
    expect(endpoint.pathname).toBe("/mcp");
    const port = Number(endpoint.port);

    const client = createMcpFnClient({ target: streamableHttpTarget(endpoint) });
    clients.push(client);
    await client.connect();
    expect(await toolNames(client)).toEqual(["getUser", "listUsers"]);
    const result = await client.tools.call("getUser", { path: { id: "7" } });
    expect(result.structuredContent).toEqual({ id: "7", name: "Ada" });

    // Bound to the IPv4 loopback address only: no other interface accepts a connection.
    const others = Object.values(networkInterfaces())
      .flat()
      .filter((entry) => entry !== undefined && !entry.internal && entry.family === "IPv4")
      .map((entry) => entry!.address);
    for (const host of [...others, "::1"]) expect({ host, connected: await canConnect(host, port) }).toEqual({ host, connected: false });

    // A request naming another Host (DNS rebinding) is refused, and so is the dotted spelling of
    // its own name: Host and mcpFn's Origin check agree on it.
    const statusFor = (headers: Record<string, string>) =>
      new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/mcp", method: "GET", headers }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.once("error", reject);
        req.end();
      });
    for (const headers of [
      { host: "rebound.example.test" },
      { host: `localhost.:${port}`, origin: `http://localhost.:${port}` },
      { host: `localhost.:${port}` },
    ]) {
      expect({ headers, status: await statusFor(headers) }).toEqual({ headers, status: 403 });
    }
  }, 30_000);
});

describe("apifn mcp --list and setup errors (built CLI)", () => {
  it("prints the tool table and skipped operations, then exits 0", async () => {
    const result = await runBin(["mcp", "--base-url", "http://127.0.0.1:9", "--list"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatchSnapshot();
    // The config and router write to the console, process.stdout and file descriptor 1 at import:
    // stderr, not the table.
    expect(result.stdout.startsWith("Tools (2):\n")).toBe(true);
    for (const line of ["fixture config loaded", "fixture config banner", "fixture config fd1", "fixture router loaded", "fixture router banner", "fixture router fd1"]) {
      expect(result.stdout).not.toContain(line);
      expect(result.stderr).toContain(line);
    }
  }, 30_000);

  it("exits 2 without --base-url when the spec lists no servers or several", async () => {
    const none = await runBin(["mcp", "--list"]);
    expect(none).toMatchObject({ code: 2, stderr: expect.stringContaining("The spec lists no servers; pass --base-url <url>.") });
    const several = await runBin(["mcp", "--spec", "two-servers.yml", "--list"]);
    expect(several).toMatchObject({ code: 2, stderr: expect.stringContaining("The spec lists 2 servers; pass --base-url <url> to choose one.") });
    // --base-url resolves both.
    expect((await runBin(["mcp", "--spec", "two-servers.yml", "--base-url", "https://two.example.test", "--list"])).code).toBe(0);
  }, 30_000);

  it("exits 2 naming a missing --header-env variable, never another header's value", async () => {
    const result = await runBin(
      ["mcp", "--base-url", apiUrl, "--header-env", `X-Upstream-Key=${KEY_ENV}`, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING"],
      { env: childEnv({ [KEY_ENV]: UPSTREAM_KEY }) }
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Environment variable APIFN_MCP_TEST_MISSING (for header X-Other) is not set");
    expect(result.stderr + result.stdout).not.toContain(UPSTREAM_KEY);
  }, 30_000);
});

describe("apifn mcp options and config (in process)", () => {
  async function list(argv: string[], cwd = FIXTURE_DIR) {
    let stdout = "";
    let stderr = "";
    const code = await runCli(["mcp", ...argv], { cwd, stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
    return { code, stdout, stderr };
  }

  it("applies the config's mcp block, with flags winning", async () => {
    const dir = await tempDir("apifn-mcp-config-");
    await writeFile(
      path.join(dir, "apifn.config.ts"),
      `export default ${JSON.stringify({
        router: path.join(FIXTURE_DIR, "router.ts"),
        mcp: { baseUrl: "http://127.0.0.1:9", allowMutations: true, prefix: "cfg_", exclude: ["listUsers"] },
      })};\n`
    );
    const fromConfig = await list(["--list"], dir);
    expect(fromConfig.code).toBe(0);
    expect(fromConfig.stdout).toMatch(/cfg_createUser .* mutating/);
    expect(fromConfig.stdout).not.toContain("cfg_listUsers");

    // cac would read `007` as the number 7; the prefix is passed as written.
    const flagged = await list(["--list", "--prefix", "007", "--exclude", "createUser"], dir);
    expect(flagged.stdout).toContain("007listUsers");
    expect(flagged.stdout).not.toMatch(/^ +007createUser/m);
    expect(flagged.stdout).not.toContain("cfg_");
  }, 60_000);

  it("prints the list and exits 0 when the config's mcp block sets list", async () => {
    const dir = await tempDir("apifn-mcp-config-list-");
    await writeFile(
      path.join(dir, "apifn.config.ts"),
      `export default ${JSON.stringify({ router: path.join(FIXTURE_DIR, "router.ts"), mcp: { baseUrl: "http://127.0.0.1:9", list: true } })};\n`
    );
    const result = await list([], dir);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^Tools \(2\):\n {2}listUsers +GET \/users /);
    expect(result.stdout).toMatch(/^ {2}getUser +GET \/users\/\{id\} /m);
    expect(result.stdout).toContain("Skipped operations (2):");
  }, 60_000);

  it("rejects malformed invocations with exit 2", async () => {
    const cases: Array<[string[], string]> = [
      [["router.ts", "--spec", "one-server.yml", "--list"], "Pass either [routerPath] or --spec, not both."],
      [["--list", "--frobnicate"], "Unknown option `--frobnicate`"],
      [["--list", "--header-env", "Authorization"], "--header-env expects <Header>=<ENV_VAR>"],
      [["--list", "--timeout", "soon", "--base-url", "http://127.0.0.1:9"], "--timeout must be an integer"],
      [["--list", "--http", "70000", "--base-url", "http://127.0.0.1:9"], "--http must be an integer from 0 to 65535"],
      [["--list", "--timeout", "2147483648", "--base-url", "http://127.0.0.1:9"], "--timeout must be an integer from 1 to 2147483647"],
      // Only the environment's own variables count: Object.prototype.toString is not a value.
      [["--list", "--header-env", "X-Odd=toString", "--base-url", "http://127.0.0.1:9"], "Environment variable toString (for header X-Odd) is not set"],
    ];
    for (const [argv, message] of cases) {
      const result = await list(argv);
      expect({ argv, code: result.code, stderr: result.stderr }).toEqual({ argv, code: 2, stderr: expect.stringContaining(message) });
    }
  }, 60_000);
});

/** Runs the CLI in process and returns what it printed, cac's console help included. */
async function runCaptured(argv: string[], cwd = FIXTURE_DIR) {
  let out = "";
  const log = vi.spyOn(console, "log").mockImplementation((...values: unknown[]) => {
    out += `${values.join(" ")}\n`;
  });
  try {
    const code = await runCli(argv, { cwd, stdout: (text) => (out += text), stderr: (text) => (out += text) });
    return { code, out };
  } finally {
    log.mockRestore();
  }
}

/** The boolean flags `apifn <command> --help` lists for a command, its global flags included. */
async function booleanFlags(command: string): Promise<string[]> {
  const { out } = await runCaptured([command, "--help"]);
  const options = out.slice(out.indexOf("Options:"));
  return options
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s{2,}/)[0])
    .filter((spec) => spec && !/[<[]/.test(spec))
    .flatMap((spec) => spec.split(/,\s*/));
}

describe("apifn mcp dispatch and process state", () => {
  it("leaves an invocation a sibling command claims to that command, for every boolean flag it registers", async () => {
    for (const sibling of ["init", "test"]) {
      const flags = await booleanFlags(sibling);
      expect(flags).toEqual(expect.arrayContaining(["--verbose", "--no-color", "--help"]));
      if (sibling === "init") expect(flags).toEqual(expect.arrayContaining(["--force", "--yes"]));
      if (sibling === "test") expect(flags).toEqual(expect.arrayContaining(["--allow-scripts", "--bail"]));
      for (const flag of flags) {
        // cac runs the last command that claims argv; mcp, registered last, must not take it.
        const result = await runCaptured([flag, sibling, "mcp", "--help"]);
        expect({ flag, sibling, code: result.code, usage: /\$ apifn (\S+)/.exec(result.out)?.[1] }).toEqual({ flag, sibling, code: 0, usage: sibling });
      }
    }
  });

  it("leaves an invocation the check pre-parser recognises to check", async () => {
    // mri would read -x as short flags, so cac's own trial parse claims only mcp here.
    const result = await runCaptured(["--config", "-x", "check", "mcp", "--help"]);
    expect({ code: result.code, usage: /\$ apifn (\S+)/.exec(result.out)?.[1] }).toEqual({ code: 0, usage: "check" });
    expect(result.out).not.toContain("apifn mcp");
  });

  it("serves stdio on the protocol streams runCli is given, never on process.stdout", async () => {
    const initialize = (id: number) =>
      `${JSON.stringify({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } })}\n`;
    const write = vi.spyOn(process.stdout, "write");
    try {
      // Explicit protocol streams.
      const protocolInput = new PassThrough();
      const protocolOutput = new PassThrough();
      let frames = "";
      const answered = new Promise<void>((resolve) =>
        protocolOutput.on("data", (chunk: Buffer) => {
          frames += chunk.toString();
          if (frames.includes('"id":7')) resolve();
        })
      );
      const run = runCli(["mcp", "--base-url", "http://127.0.0.1:9"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
      protocolInput.write(initialize(7));
      await answered;
      protocolInput.end();
      expect(await run).toBe(0);
      expect(JSON.parse(frames.split("\n")[0])).toMatchObject({ id: 7, result: { serverInfo: { name: "Fixture API" } } });

      // Only a stdout callback: the frames go to it.
      const input = new PassThrough();
      let text = "";
      let gotFrame!: () => void;
      const textAnswered = new Promise<void>((resolve) => (gotFrame = resolve));
      const textRun = runCli(["mcp", "--base-url", "http://127.0.0.1:9"], {
        cwd: FIXTURE_DIR,
        stderr: () => {},
        protocolInput: input,
        stdout: (chunk) => {
          text += chunk;
          if (text.includes('"id":8')) gotFrame();
        },
      });
      input.write(initialize(8));
      await textAnswered;
      input.end();
      expect(await textRun).toBe(0);

      // An output that closes (the client went away) stops the server though its input stays open.
      const openInput = new PassThrough();
      const closingOutput = new PassThrough();
      const closingAnswered = new Promise<void>((resolve) => closingOutput.once("data", () => resolve()));
      const closingRun = runCli(["mcp", "--base-url", "http://127.0.0.1:9"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput: openInput, protocolOutput: closingOutput });
      openInput.write(initialize(9));
      await closingAnswered;
      closingOutput.destroy();
      expect(await closingRun).toBe(0);

      const protocolWrites = write.mock.calls.filter(([chunk]) => String(chunk).includes("jsonrpc"));
      expect(protocolWrites).toEqual([]);
    } finally {
      write.mockRestore();
    }
  }, 60_000);

  it("is the command when cac claims argv for mcp alone", async () => {
    for (const argv of [["mcp"], ["--config", "apifn.config.ts", "mcp"], ["--verbose", "mcp"], ["--no-color", "mcp"], ["--list", "mcp"]]) {
      const result = await runCaptured([...argv, "--help"]);
      expect({ argv, usage: /\$ apifn (\S+)/.exec(result.out)?.[1] }).toEqual({ argv, usage: "mcp" });
    }
  });

  it("leaves sibling commands whose option value is mcp to those commands", async () => {
    for (const [argv, usage] of [
      [["--output", "mcp", "generate"], "generate"],
      [["--env", "mcp", "test"], "test"],
      [["-o", "mcp", "generate"], "generate"],
    ] as const) {
      const result = await runCaptured([...argv, "--help"]);
      expect({ argv, usage: /\$ apifn (\S+)/.exec(result.out)?.[1] }).toEqual({ argv, usage });
    }
    for (const argv of [["--output", "mcp", "generate", "./nope.ts"], ["--env", "mcp", "test", "./nope"]]) {
      const { out } = await runCaptured(argv);
      expect({ argv, out }).toEqual({ argv, out: expect.not.stringContaining("Unknown option") });
      expect(out).not.toContain("apifn mcp");
    }
  });

  it("leaves the console and process.stdout as they were in --list, --http and stdio modes, while serving too", async () => {
    const methods = ["log", "info", "debug", "dir", "table", "warn", "error", "trace"] as const;
    const before = { write: process.stdout.write, ...Object.fromEntries(methods.map((name) => [name, console[name]])) };
    const unchanged = (when: string) => {
      const now = { write: process.stdout.write, ...Object.fromEntries(methods.map((name) => [name, console[name]])) };
      for (const [name, value] of Object.entries(before)) expect({ when, name, same: now[name as keyof typeof now] === value }).toEqual({ when, name, same: true });
    };
    const quietOptions = { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {} };

    expect(await runCli(["mcp", "--base-url", "http://127.0.0.1:9", "--list"], quietOptions)).toBe(0);
    unchanged("after --list");

    const http = new AbortController();
    let httpLog = "";
    let listening!: () => void;
    const started = new Promise<void>((resolve) => (listening = resolve));
    const httpRun = runCli(["mcp", "--base-url", "http://127.0.0.1:9", "--http", "0"], {
      cwd: FIXTURE_DIR,
      signal: http.signal,
      stdout: () => {},
      stderr: (text) => {
        httpLog += text;
        if (httpLog.includes("listening on")) listening();
      },
    });
    await started;
    unchanged("while serving --http");
    http.abort();
    expect(await httpRun).toBe(0);
    unchanged("after --http");

    // stdio through injected streams: the protocol channel is the stream, never process.stdout.
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let frames = "";
    const answered = new Promise<void>((resolve) =>
      stdout.on("data", (chunk: Buffer) => {
        frames += chunk.toString();
        if (frames.includes('"id":1')) resolve();
      })
    );
    const stdioRun = runMcpCommand({ args: parseMcpArgv(["mcp", "--base-url", "http://127.0.0.1:9"]), cwd: FIXTURE_DIR, writeStderr: () => {}, stdin, stdout });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } } })}\n`);
    await answered;
    unchanged("while serving stdio");
    stdin.end();
    expect(await stdioRun).toBe(0);
    unchanged("after stdio");
    expect(JSON.parse(frames.split("\n")[0])).toMatchObject({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "Fixture API" } } });
  }, 60_000);

  it("stops waiting at once for a stdin that already ended or was destroyed, and removes its listeners", async () => {
    const destroyed = new PassThrough();
    destroyed.destroy();
    await waitForShutdown(undefined, destroyed);
    const ended = new PassThrough();
    ended.end();
    ended.resume();
    await new Promise((resolve) => ended.once("end", resolve));
    await waitForShutdown(undefined, ended);

    const open = new PassThrough();
    const controller = new AbortController();
    const waiting = waitForShutdown(controller.signal, open);
    expect(open.listenerCount("end")).toBe(1);
    controller.abort();
    await waiting;
    expect({ end: open.listenerCount("end"), close: open.listenerCount("close") }).toEqual({ end: 0, close: 0 });
  });

  it("accepts its own loopback Host, without a port only on port 80, and not the dotted spelling", () => {
    expect([...ownHosts(80)].sort()).toEqual(["127.0.0.1", "127.0.0.1:80", "localhost", "localhost:80"]);
    expect([...ownHosts(8080)].sort()).toEqual(["127.0.0.1:8080", "localhost:8080"]);
    for (const host of ["localhost:8080", "LOCALHOST:8080", "127.0.0.1:8080"]) {
      expect({ host, own: isOwnHost(host, 8080) }).toEqual({ host, own: true });
    }
    expect(isOwnHost("localhost", 80)).toBe(true);
    expect(isOwnHost("localhost.", 80)).toBe(false);
    for (const host of [undefined, "", "localhost.:8080", "localhost..:8080", "localhost:8081", "localhost", "rebound.example.test:8080", "localhost.example.test:8080"]) {
      expect({ host, own: isOwnHost(host, 8080) }).toEqual({ host, own: false });
    }
  });
});

describe("apifn mcp loader and stdio framing", () => {
  const ROUTER = path.join(FIXTURE_DIR, "router.ts");
  const BASE = "http://127.0.0.1:9";

  async function configDir(prefix: string, source: string): Promise<string> {
    const dir = await tempDir(prefix);
    await writeFile(path.join(dir, "apifn.config.ts"), source);
    return dir;
  }

  // A config whose loader ignores its closed IPC channel and SIGTERM and never finishes loading.
  const STUBBORN_CONFIG =
    `process.removeAllListeners("disconnect");\nprocess.on("disconnect", () => {});\nprocess.on("SIGTERM", () => {});\n` +
    `setInterval(() => {}, 1000);\nconsole.error("loader-pid=" + process.pid);\nawait new Promise(() => {});\nexport default {};\n`;

  async function runSplit(argv: string[], cwd: string) {
    let stdout = "";
    let stderr = "";
    const code = await runCli(argv, { cwd, stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
    return { code, stdout, stderr };
  }

  async function listIn(cwd: string) {
    let stdout = "";
    let stderr = "";
    const code = await runCli(["mcp", "--list"], { cwd, stdout: (text) => (stdout += text), stderr: (text) => (stderr += text) });
    return { code, stdout, stderr };
  }

  it("refuses an mcp block that is not plain data instead of serving what it did not check", async () => {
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
    ]) {
      const dir = await configDir(prefix, `export default { router: ${JSON.stringify(ROUTER)}, mcp: ${mcp} };\n`);
      const result = await listIn(dir);
      expect({ prefix, code: result.code, stdout: result.stdout }).toEqual({ prefix, code: 2, stdout: "" });
      expect(result.stderr).toMatch(/mcp( must be a plain object|\.exclude must be a string\[\]|\.headers must be a plain enumerable data property)/);
    }
  }, 60_000);

  it("stops a loader that ignores SIGTERM and never finishes loading when the command is aborted", async () => {
    const dir = await configDir("apifn-mcp-stubborn-", STUBBORN_CONFIG);
    const controller = new AbortController();
    let stderr = "";
    let pid = 0;
    let loading!: () => void;
    const started = new Promise<void>((resolve) => (loading = resolve));
    const run = runMcpCommand({
      args: parseMcpArgv(["mcp", "--base-url", BASE]),
      cwd: dir,
      signal: controller.signal,
      writeStderr: (text) => {
        stderr += text;
        const match = /loader-pid=(\d+)/.exec(stderr);
        if (match) {
          pid = Number(match[1]);
          loading();
        }
      },
    });
    await started;
    const abortedAt = Date.now();
    controller.abort();
    const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), LOADER_KILL_GRACE_MS + 5_000))]);
    expect(outcome).toBe(0);
    // Windows ends the loader at SIGTERM itself, so the grace is waited for only elsewhere.
    if (process.platform !== "win32") expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(LOADER_KILL_GRACE_MS - 100);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }, 60_000);

  // Windows has no SIGTERM or SIGHUP delivery to a Node process (only Ctrl-C), as the README says.
  it.skipIf(process.platform === "win32")("stops a stubborn loader, then ends by the same signal, when the built binary gets SIGTERM, SIGINT or SIGHUP while loading", async () => {
    const dir = await configDir("apifn-mcp-stubborn-bin-", STUBBORN_CONFIG);
    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      const child = spawn(process.execPath, [BIN, "mcp", "--base-url", BASE], { cwd: dir, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      let stderr = "";
      const loaderPid = await new Promise<number>((resolve) =>
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
          const match = /loader-pid=(\d+)/.exec(stderr);
          if (match) resolve(Number(match[1]));
        })
      );
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.once("exit", (code, exitSignal) => resolve({ code, signal: exitSignal }))
      );
      child.kill(signal);
      const outcome = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), LOADER_KILL_GRACE_MS + 5_000))]);
      expect({ signal, outcome }).toEqual({ signal, outcome: { code: null, signal } });
      expect(() => process.kill(loaderPid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    }
  }, 60_000);

  it("owns the process signals through the binary's owner only while mcp runs", async () => {
    const counts = () => (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal) => process.listenerCount(signal));
    const before = counts();
    let during: number[] = [];
    const code = await withSignalAbort((owner) =>
      runCli(["mcp", "--base-url", BASE, "--list"], { ...owner, cwd: FIXTURE_DIR, stdout: () => (during = counts()), stderr: () => {} })
    );
    expect({ code, during, after: counts() }).toEqual({ code: 0, during: before.map((count) => count + 1), after: before });
  }, 30_000);

  it("takes the loader's tagged reply, not a message a user module sends first", async () => {
    const dir = await configDir(
      "apifn-mcp-send-",
      `process.send?.({ ready: true });\nprocess.send?.({ type: "other", ok: false, error: "not the loader" });\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const result = await listIn(dir);
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: expect.not.stringContaining("not the loader") });
    expect(result.stdout).toMatch(/^Tools \(2\):/);
  }, 60_000);

  it("forwards everything the user modules print before the loader exits", async () => {
    const size = 4 * 1024 * 1024;
    const dir = await configDir(
      "apifn-mcp-flush-",
      `process.stdout.write("o".repeat(${size}) + "END-STDOUT\\n");\nprocess.stderr.write("e".repeat(${size}) + "END-STDERR\\n");\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const result = await listIn(dir);
    expect(result.code).toBe(0);
    expect({ stdout: result.stderr.split("o").length - 1 >= size, end: result.stderr.includes("END-STDOUT") }).toEqual({ stdout: true, end: true });
    expect({ stderr: result.stderr.split("e").length - 1 >= size, end: result.stderr.includes("END-STDERR") }).toEqual({ stderr: true, end: true });
    expect(result.stdout).not.toContain("END-");
  }, 60_000);

  it("forwards everything the loader wrote when this process stops reading for longer than the loader's flush wait", async () => {
    // More than a pipe holds, so the loader still has output queued when it is ready to exit.
    const size = 1024 * 1024;
    const dir = await configDir(
      "apifn-mcp-busy-",
      `process.stderr.write("FIRST\\n");\n` +
        `process.stdout.write("o".repeat(${size}) + "END-STDOUT\\n");\nprocess.stderr.write("e".repeat(${size}) + "END-STDERR\\n");\n` +
        // A spec, not the fixture router: its fs.writeSync to a full pipe would fail with EAGAIN.
        `export default { mcp: { spec: ${JSON.stringify(path.join(FIXTURE_DIR, "one-server.yml"))} } };\n`
    );
    let stdout = "";
    let stderr = "";
    let blocked = false;
    const code = await runCli(["mcp", "--list"], {
      cwd: dir,
      stdout: (text) => (stdout += text),
      stderr: (text) => {
        stderr += text;
        if (!blocked && stderr.includes("FIRST")) {
          // This process reads nothing for longer than the loader waits for its flush callbacks
          // (5s after its reply) and longer than the pipes' idle window.
          blocked = true;
          const until = Date.now() + 8_000;
          while (Date.now() < until);
        }
      },
    });
    expect({ code, tail: code === 0 ? "" : stderr.replace(/[oe]{100,}/g, "<run>").slice(-600) }).toEqual({ code: 0, tail: "" });
    expect({ stdout: stderr.split("o").length - 1 >= size, end: stderr.includes("END-STDOUT") }).toEqual({ stdout: true, end: true });
    expect({ stderr: stderr.split("e").length - 1 >= size, end: stderr.includes("END-STDERR") }).toEqual({ stderr: true, end: true });
    expect(stdout).not.toContain("END-");
  }, 60_000);

  it("stops waiting for loader pipes a process the user modules started keeps open", async () => {
    const dir = await configDir(
      "apifn-mcp-grandchild-",
      `import { spawn } from "node:child_process";\n` +
        `const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true });\n` +
        `holder.unref();\nconsole.error("holder-pid=" + holder.pid);\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const startedAt = Date.now();
    const result = await listIn(dir);
    const holder = Number(/holder-pid=(\d+)/.exec(result.stderr)?.[1]);
    try {
      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/^Tools \(2\):/);
      // Released after the pipes' idle window, well before the holder's minute is up.
      expect(Date.now() - startedAt).toBeLessThan(20_000);
      expect(() => process.kill(holder, 0)).not.toThrow();
    } finally {
      if (holder) process.kill(holder);
    }
  }, 60_000);

  it("fails with exit 2, leaving no loader behind, when writeStderr throws", async () => {
    let calls = 0;
    const code = await runMcpCommand({
      args: parseMcpArgv(["mcp", "--base-url", BASE, "--list"]),
      cwd: FIXTURE_DIR,
      writeStdout: () => {},
      writeStderr: () => {
        calls += 1;
        throw new Error("stderr sink closed");
      },
    });
    expect(code).toBe(2);
    expect(calls).toBeGreaterThan(0);
  }, 60_000);

  it("exits when the server goes away while user code is still loading", async () => {
    const dir = await configDir(
      "apifn-mcp-orphan-",
      `console.log("config loading");\nsetInterval(() => {}, 1000);\nawait new Promise(() => {});\nexport default {};\n`
    );
    const loader = spawn(process.execPath, [path.join(BUILD_DIR, "mcp-loader.js")], { cwd: dir, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    children.push(loader);
    const exited = new Promise<number | null>((resolve) => loader.once("exit", (code) => resolve(code)));
    loader.send({ cwd: dir });
    await new Promise<void>((resolve) => loader.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("config loading") && resolve()));
    // The IPC channel closes as it does when the server process is killed.
    loader.disconnect();
    const outcome = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 5_000))]);
    expect(outcome).not.toBe("still running");
  }, 60_000);

  it("drops a stdio line longer than the frame limit and keeps reading the lines after it", () => {
    const input = new PassThrough();
    const transport = new LineTransport(input, new PassThrough(), 64);
    const messages: unknown[] = [];
    const errors: string[] = [];
    transport.onmessage = (message) => messages.push(message);
    transport.onerror = (error) => errors.push(error.message);
    void transport.start();
    const frame = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" });

    // A valid frame split across chunks.
    input.write(frame(1).slice(0, 10));
    input.write(`${frame(1).slice(10)}\n`);
    // An unterminated line past the limit, over several chunks, then its end and a valid frame.
    input.write("x".repeat(40));
    input.write("x".repeat(40));
    input.write("x".repeat(400));
    // Reported and dropped as soon as it passes the limit, not buffered until its newline.
    expect(errors).toHaveLength(1);
    input.write(`xxx\n${frame(2)}\n`);
    // A whole oversized line inside one chunk, between valid frames.
    input.write(`${frame(3)}\n${"y".repeat(100)}\n${frame(4).slice(0, 5)}`);
    input.write(`${frame(4).slice(5)}\n`);

    expect(messages.map((message) => (message as { id: number }).id)).toEqual([1, 2, 3, 4]);
    expect(errors).toEqual([expect.stringContaining("longer than 64"), expect.stringContaining("longer than 64")]);
  });

  it("accepts a line at the frame limit whatever chunk its CRLF is split across", () => {
    const input = new PassThrough();
    const transport = new LineTransport(input, new PassThrough(), 64);
    const messages: unknown[] = [];
    const errors: string[] = [];
    transport.onmessage = (message) => messages.push(message);
    transport.onerror = (error) => errors.push(error.message);
    void transport.start();
    const head = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping", params: { p: "" } });
    const line = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping", params: { p: "x".repeat(64 - head.length) } });
    expect(line).toHaveLength(64);
    input.write(`${line}\r`);
    input.write("\n");
    input.write(`${line}\r\n`);
    expect({ messages: messages.length, errors }).toEqual({ messages: 2, errors: [] });
  });

  it("rejects a pending send and closes when the output is destroyed or fails, leaving no listener", async () => {
    const message = { jsonrpc: "2.0" as const, id: 1, result: {} };
    for (const failure of [undefined, new Error("test output failure")]) {
      // A highWaterMark of 1 and no reader: every write waits for a drain that never comes.
      const output = new PassThrough({ highWaterMark: 1 });
      const transport = new LineTransport(new PassThrough(), output);
      const errors: string[] = [];
      let closes = 0;
      transport.onerror = (error) => errors.push(error.message);
      transport.onclose = () => (closes += 1);
      await transport.start();
      const sending = transport.send(message);
      expect(output.listenerCount("drain")).toBe(1);
      output.destroy(failure);
      await expect(sending).rejects.toThrow("closed before the message was written");
      await transport.closed;
      // Only the no-op error sink a closed transport leaves behind.
      expect({ closes, drain: output.listenerCount("drain"), error: output.listenerCount("error"), close: output.listenerCount("close") }).toEqual({
        closes: 1,
        drain: 0,
        error: 1,
        close: 0,
      });
      expect(errors).toEqual([failure ? "test output failure" : "The stdio output closed"]);
      await expect(transport.send(message)).rejects.toThrow("is closed");
    }
  });

  it("closes at start, once, for an output destroyed or ended before serving started", async () => {
    for (const [label, output] of [
      ["destroyed", Object.assign(new PassThrough(), { label: "destroyed" })],
      ["ended", Object.assign(new PassThrough(), { label: "ended" })],
    ] as const) {
      if (label === "destroyed") output.destroy();
      else output.end();
      const transport = new LineTransport(new PassThrough(), output);
      const errors: string[] = [];
      let closes = 0;
      transport.onerror = (error) => errors.push(error.message);
      transport.onclose = () => (closes += 1);
      await transport.start();
      await transport.closed;
      expect({ label, closes, errors }).toEqual({ label, closes: 1, errors: ["The stdio output closed before serving started"] });
      await expect(transport.send({ jsonrpc: "2.0", id: 1, result: {} })).rejects.toThrow("is closed");
    }
  });

  it("settles a backpressured send when an output without autoDestroy finishes, and swallows a late error", async () => {
    // Holds each write's callback: the send waits for a drain, and once the output is ending the
    // completed write emits only "finish" (no drain, and no close without autoDestroy).
    const held: Array<() => void> = [];
    const output = new Writable({ highWaterMark: 1, autoDestroy: false, write: (_chunk, _encoding, callback) => void held.push(() => callback()) });
    const transport = new LineTransport(new PassThrough(), output);
    const errors: string[] = [];
    transport.onerror = (error) => errors.push(error.message);
    await transport.start();
    const sending = transport.send({ jsonrpc: "2.0", id: 1, result: {} });
    expect(output.listenerCount("drain")).toBe(1);
    output.end();
    held.shift()!();
    await expect(sending).rejects.toThrow("closed before the message was written");
    await transport.closed;
    expect(errors).toEqual(["The stdio output closed"]);
    expect(["drain", "finish", "close"].map((event) => output.listenerCount(event))).toEqual([0, 0, 0]);
    // A write accepted before the close failing afterwards (EPIPE): no uncaught stream error.
    expect(output.listenerCount("error")).toBe(1);
    expect(() => output.emit("error", new Error("test late EPIPE"))).not.toThrow();
    expect(errors).toEqual(["The stdio output closed"]);
  });

  it("returns from stdio serving when its protocol output goes away while the config loads, stdin still open", async () => {
    const protocolInput = new PassThrough();
    const protocolOutput = new PassThrough();
    const run = runCli(["mcp", "--base-url", BASE], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
    protocolOutput.destroy();
    const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 20_000))]);
    expect(outcome).toBe(0);
    expect(protocolInput.readableEnded).toBe(false);
  }, 30_000);

  it("returns from stdio serving, with nothing uncaught, when its protocol output fails with an error while the config loads", async () => {
    const dir = await configDir(
      "apifn-mcp-slow-",
      `console.error("config loading");\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const protocolInput = new PassThrough();
      const protocolOutput = new PassThrough();
      let stderr = "";
      let destroyed = false;
      const run = runCli(["mcp"], {
        cwd: dir,
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
          if (!destroyed && stderr.includes("config loading")) {
            destroyed = true;
            // No listener of the test's own: only the command's can take this error.
            protocolOutput.destroy(new Error("test protocol output failed"));
          }
        },
        protocolInput,
        protocolOutput,
      });
      const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 20_000))]);
      await new Promise((resolve) => setImmediate(resolve));
      expect({ destroyed, outcome, uncaught }).toEqual({ destroyed: true, outcome: 0, uncaught: [] });
      expect(protocolInput.readableEnded).toBe(false);
      expect(["close", "finish"].map((event) => protocolOutput.listenerCount(event))).toEqual([0, 0]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 30_000);

  it("returns from stdio serving, with nothing uncaught and no listener left, when its protocol input fails with an error while the config loads", async () => {
    const dir = await configDir(
      "apifn-mcp-slow-input-",
      `console.error("config loading");\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const protocolInput = new PassThrough();
      const protocolOutput = new PassThrough();
      let stderr = "";
      let destroyed = false;
      const run = runCli(["mcp"], {
        cwd: dir,
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
          if (!destroyed && stderr.includes("config loading")) {
            destroyed = true;
            // No listener of the test's own: only the command's can take this error.
            protocolInput.destroy(new Error("test protocol input failed"));
          }
        },
        protocolInput,
        protocolOutput,
      });
      const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 20_000))]);
      await new Promise((resolve) => setImmediate(resolve));
      expect({ destroyed, outcome, uncaught }).toEqual({ destroyed: true, outcome: 0, uncaught: [] });
      expect(["error", "data", "end", "close"].map((event) => protocolInput.listenerCount(event))).toEqual([0, 0, 0, 0]);
      expect(["close", "finish"].map((event) => protocolOutput.listenerCount(event))).toEqual([0, 0]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 30_000);

  it("closes once and releases the input when an input without autoDestroy emits an error after start", async () => {
    const input = new Readable({ read() {}, autoDestroy: false });
    const output = new PassThrough();
    const transport = new LineTransport(input, output);
    const errors: string[] = [];
    let closes = 0;
    transport.onerror = (error) => errors.push(error.message);
    transport.onclose = () => (closes += 1);
    await transport.start();
    input.emit("error", new Error("test input failed"));
    await transport.closed;
    expect({ closes, errors }).toEqual({ closes: 1, errors: ["test input failed"] });
    expect(["data", "error", "end", "close"].map((event) => input.listenerCount(event))).toEqual([0, 0, 0, 0]);
    expect(["close", "finish"].map((event) => output.listenerCount(event))).toEqual([0, 0]);
  });

  it("returns from stdio serving when its protocol input emits an error after the first response", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      const protocolInput = new Readable({ read() {}, autoDestroy: false });
      const protocolOutput = new PassThrough();
      let frames = "";
      let answered!: () => void;
      const firstResponse = new Promise<void>((resolve) => (answered = resolve));
      protocolOutput.on("data", (chunk: Buffer) => {
        frames += chunk.toString();
        if (frames.includes('"id":1')) answered();
      });
      const run = runCli(["mcp", "--base-url", BASE], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
      protocolInput.push(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0.0.0" } } })}\n`
      );
      await firstResponse;
      protocolInput.emit("error", new Error("test protocol input failed"));
      const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 20_000))]);
      await new Promise((resolve) => setImmediate(resolve));
      expect({ outcome, uncaught }).toEqual({ outcome: 0, uncaught: [] });
      expect(["error", "end", "close"].map((event) => protocolInput.listenerCount(event))).toEqual([0, 0, 0]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 30_000);

  it("stops loading, leaving no loader or listener, when the protocol output or input fails while a router import never settles", async () => {
    const dir = await configDir("apifn-mcp-never-", `export default { router: "./never.ts" };\n`);
    await writeFile(path.join(dir, "never.ts"), `console.error("loader-pid=" + process.pid);\nawait new Promise(() => {});\nexport default {};\n`);
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      for (const failure of ["output", "input"] as const) {
        const protocolInput = new PassThrough();
        const protocolOutput = new PassThrough();
        let stderr = "";
        let pid = 0;
        let loading!: () => void;
        const started = new Promise<void>((resolve) => (loading = resolve));
        const run = runCli(["mcp", "--base-url", BASE], {
          cwd: dir,
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
            const match = /loader-pid=(\d+)/.exec(stderr);
            if (match && !pid) {
              pid = Number(match[1]);
              loading();
            }
          },
          protocolInput,
          protocolOutput,
        });
        await started;
        if (failure === "output") protocolOutput.destroy();
        else protocolInput.destroy(new Error("test protocol input failed"));
        const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), LOADER_KILL_GRACE_MS + 5_000))]);
        await new Promise((resolve) => setImmediate(resolve));
        expect({ failure, outcome, uncaught }).toEqual({ failure, outcome: 0, uncaught: [] });
        expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
        expect(["error", "end", "close"].map((event) => protocolInput.listenerCount(event))).toEqual([0, 0, 0]);
        expect(["close", "finish"].map((event) => protocolOutput.listenerCount(event))).toEqual([0, 0]);
      }
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 60_000);

  it("exits 2 saying so, leaving no loader, when the client closes a real stdin pipe while a router import never settles", async () => {
    const dir = await configDir("apifn-mcp-pipe-eof-", `export default { router: "./never.ts" };\n`);
    await writeFile(path.join(dir, "never.ts"), `console.error("loader-pid=" + process.pid);\nawait new Promise(() => {});\nexport default {};\n`);
    const child = spawn(process.execPath, [BIN, "mcp", "--base-url", BASE], { cwd: dir, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    let stderr = "";
    const pid = await new Promise<number>((resolve) =>
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        const match = /loader-pid=(\d+)/.exec(stderr);
        if (match) resolve(Number(match[1]));
      })
    );
    // The client leaves with stdout still open: only the end of stdin says so.
    child.stdin.end();
    const limit = STDIN_EOF_LOAD_GRACE_MS + LOADER_KILL_GRACE_MS + 3_000;
    const outcome = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), limit))]);
    expect(outcome).toBe(2);
    expect(stderr).toContain("The stdio input ended while loading");
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }, 30_000);

  it("never turns an ended stdin into a silent exit 0: a slow config is still set-up-checked, a slow router exits 2 saying so", async () => {
    const slowConfig = await configDir("apifn-mcp-slow-config-", `await new Promise((resolve) => setTimeout(resolve, 6_000));\nexport default { router: ${JSON.stringify(ROUTER)} };\n`);
    const slowRouter = await configDir("apifn-mcp-slow-router-", `export default { router: "./slow.ts" };\n`);
    await writeFile(path.join(slowRouter, "slow.ts"), `await new Promise((resolve) => setTimeout(resolve, 6_000));\nexport { default } from ${JSON.stringify(ROUTER)};\n`);
    const args = ["mcp", "--base-url", BASE, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING"];
    // stdin from /dev/null: ended from the start.
    const [config, router] = await Promise.all([runBin(args, { cwd: slowConfig }), runBin(args, { cwd: slowRouter })]);
    expect({ code: config.code, named: config.stderr.includes("APIFN_MCP_TEST_MISSING") }).toEqual({ code: 2, named: true });
    expect({ code: router.code, said: router.stderr.includes("The stdio input ended while loading") }).toEqual({ code: 2, said: true });
  }, 40_000);

  it("stops a config import that never settles only on a signal, as in every mode, even when the protocol output goes away", async () => {
    const dir = await configDir("apifn-mcp-never-config-", `console.error("loader-pid=" + process.pid);\nawait new Promise(() => {});\nexport default {};\n`);
    const protocolOutput = new PassThrough();
    const controller = new AbortController();
    let stderr = "";
    let pid = 0;
    let loading!: () => void;
    const started = new Promise<void>((resolve) => (loading = resolve));
    const run = runCli(["mcp", "--base-url", BASE], {
      cwd: dir,
      signal: controller.signal,
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
        const match = /loader-pid=(\d+)/.exec(stderr);
        if (match && !pid) {
          pid = Number(match[1]);
          loading();
        }
      },
      protocolInput: new PassThrough(),
      protocolOutput,
    });
    await started;
    protocolOutput.destroy();
    // The mode is still unknown (the config selects it), so the loader keeps running.
    expect(await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), 1_500))])).toBe("still loading");
    controller.abort();
    expect(await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), LOADER_KILL_GRACE_MS + 3_000))])).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }, 30_000);

  /** Serves `frames` written before serving starts (or right after initialize), returning the ids answered in order. */
  async function serveEarly(dir: string, frames: string[], phase: "before" | "after", last: number, args = ["--spec", path.join(FIXTURE_DIR, "one-server.yml")]): Promise<{ ids: unknown[]; code: unknown }> {
    const protocolInput = new PassThrough();
    const protocolOutput = new PassThrough();
    const controller = new AbortController();
    let out = "";
    let answered!: () => void;
    const done = new Promise<void>((resolve) => (answered = resolve));
    protocolOutput.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes(`"id":${last},`) || out.includes(`"id":${last}}`)) answered();
    });
    const initialize = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } };
    protocolInput.write(`${JSON.stringify(initialize)}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const rest = () => frames.forEach((frame) => protocolInput.write(frame));
    if (phase === "before") rest();
    else protocolOutput.once("data", rest);
    const run = runCli(["mcp", ...args], { cwd: dir, signal: controller.signal, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
    await Promise.race([done, run, new Promise((resolve) => setTimeout(resolve, 40_000))]);
    controller.abort();
    const code = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 5_000))]);
    const ids = out.trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { id?: unknown }).id);
    return { ids, code };
  }
  const ping = (id: number, pad = "") => `${JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { _meta: { pad } } })}\n`;

  it("answers, in order, more than the read-ahead limit of small frames sent before serving starts", async () => {
    const dir = await configDir("apifn-mcp-read-ahead-", `await new Promise((resolve) => setTimeout(resolve, 1_000));\nexport default {};\n`);
    const count = Math.ceil(MAX_STDIO_FRAME / 1_000) + 500;
    const frames = Array.from({ length: count }, (_, index) => ping(index + 1, "x".repeat(1_000)));
    const { ids, code } = await serveEarly(dir, frames, "before", count);
    expect({ code, answered: ids.length, inOrder: ids.every((id, index) => id === index) }).toEqual({ code: 0, answered: count + 1, inOrder: true });
  }, 60_000);

  it("answers every frame of more than the read-ahead limit sent while a router load outlasts the end grace, the input still open", async () => {
    const dir = await configDir("apifn-mcp-read-ahead-slow-", `export default { router: "./slow.ts", mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`);
    await writeFile(path.join(dir, "slow.ts"), `await new Promise((resolve) => setTimeout(resolve, ${STDIN_EOF_LOAD_GRACE_MS + 1_500}));\nexport { default } from ${JSON.stringify(ROUTER)};\n`);
    const count = Math.ceil(MAX_STDIO_FRAME / 1_000) + 500;
    const frames = Array.from({ length: count }, (_, index) => ping(index + 1, "x".repeat(1_000)));
    const { ids, code } = await serveEarly(dir, frames, "before", count, []);
    expect({ code, answered: ids.length, inOrder: ids.every((id, index) => id === index) }).toEqual({ code: 0, answered: count + 1, inOrder: true });
  }, 60_000);

  it("frames a multibyte frame over the limit in bytes, and drops an oversized line, the same before and after serving starts", async () => {
    const dir = await configDir("apifn-mcp-early-framing-", `await new Promise((resolve) => setTimeout(resolve, 1_000));\nexport default {};\n`);
    // Within the frame limit in characters, past MAX_STDIO_FRAME (and the read-ahead) in UTF-8 bytes.
    const multibyte = ping(1, "\u00e9".repeat(Math.ceil(MAX_STDIO_FRAME * 0.6)));
    const frames = [multibyte, `${"x".repeat(MAX_STDIO_FRAME + 10)}\n`, ping(2)];
    for (const phase of ["before", "after"] as const) {
      expect({ phase, ...(await serveEarly(dir, frames, phase, 2)) }).toEqual({ phase, ids: [0, 1, 2], code: 0 });
    }
  }, 90_000);

  it("leaves the protocol input's bytes, end, pause and readers to the caller when the config selects list or http", async () => {
    for (const mode of ["list: true", "http: 0"]) {
      const dir = await configDir(
        "apifn-mcp-list-input-",
        `await new Promise((resolve) => setTimeout(resolve, 300));\nexport default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)}, ${mode} } };\n`
      );
      const run = async (protocolInput: PassThrough, callerReaders = 0) => {
        const controller = new AbortController();
        let stdout = "";
        const code = await runCli(["mcp"], {
          cwd: dir,
          signal: controller.signal,
          stdout: (text) => (stdout += text),
          stderr: (text) => text.includes("MCP server listening") && controller.abort(),
          protocolInput,
          protocolOutput: new PassThrough(),
        });
        expect({ mode, code, ran: mode === "http: 0" || stdout.startsWith("Tools (") }).toEqual({ mode, code: 0, ran: true });
        expect({ mode, listeners: ["data", "end", "close", "error"].map((event) => protocolInput.listenerCount(event)) }).toEqual({ mode, listeners: [callerReaders, 0, 0, 0] });
      };
      // Never read while the mode is unknown: its bytes and its end are still the caller's.
      const ended = new PassThrough();
      ended.end("caller data\n");
      await run(ended);
      expect({ mode, flowing: ended.readableFlowing }).toEqual({ mode, flowing: null });
      let rest = "";
      ended.on("data", (chunk: Buffer) => (rest += chunk.toString()));
      await new Promise((resolve) => ended.once("end", resolve));
      expect({ mode, rest }).toEqual({ mode, rest: "caller data\n" });
      // A caller's own reader, attached while the config loads, gets each chunk once.
      const consumed = new PassThrough();
      let seen = "";
      setTimeout(() => {
        consumed.on("data", (chunk: Buffer) => (seen += chunk.toString()));
        consumed.write("once\n");
      }, 100);
      await run(consumed, 1);
      await new Promise((resolve) => setImmediate(resolve));
      expect({ mode, seen, flowing: consumed.readableFlowing }).toEqual({ mode, seen: "once\n", flowing: true });
      // A caller's pause stays.
      const paused = new PassThrough();
      paused.pause();
      paused.write("kept\n");
      await run(paused);
      expect({ mode, flowing: paused.readableFlowing, data: String(paused.read()) }).toEqual({ mode, flowing: false, data: "kept\n" });
    }
  }, 60_000);

  it("serves a retry on the same protocol input after an earlier run paused it on a setup error or on shutdown", async () => {
    const spec = path.join(FIXTURE_DIR, "one-server.yml");
    const protocolInput = new PassThrough();
    const frame = (id: number) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })}\n`;
    const serve = async (id: number) => {
      const protocolOutput = new PassThrough();
      const controller = new AbortController();
      let out = "";
      protocolOutput.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (new RegExp(`"id":${id}[,}]`).test(out)) controller.abort();
      });
      const run = runCli(["mcp", "--spec", spec], { cwd: FIXTURE_DIR, signal: controller.signal, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
      return { id, code: await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("not answered"), 10_000))]) };
    };
    // Read once stdio is confirmed, then put back and paused when setup fails.
    protocolInput.write(frame(1));
    const failed = await runCli(["mcp", "--spec", spec, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput: new PassThrough() });
    expect({ failed, flowing: protocolInput.readableFlowing }).toEqual({ failed: 2, flowing: false });
    expect(await serve(1)).toEqual({ id: 1, code: 0 });
    // Paused again by the transport's close: the next run still reads it.
    expect(protocolInput.readableFlowing).toBe(false);
    protocolInput.write(frame(2));
    expect(await serve(2)).toEqual({ id: 2, code: 0 });
  }, 30_000);

  it("treats a full read-ahead as backpressure, never as an end: a router import that never settles is then stopped only by a signal", async () => {
    const dir = await configDir("apifn-mcp-read-ahead-end-", `export default { router: "./never.ts" };\n`);
    await writeFile(path.join(dir, "never.ts"), `console.error("loader-pid=" + process.pid);\nawait new Promise(() => {});\nexport default {};\n`);
    const protocolInput = new PassThrough();
    let stderr = "";
    let pid = 0;
    let loading!: () => void;
    const started = new Promise<void>((resolve) => (loading = resolve));
    const controller = new AbortController();
    const run = runCli(["mcp", "--base-url", BASE], {
      cwd: dir,
      signal: controller.signal,
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
        const match = /loader-pid=(\d+)/.exec(stderr);
        if (match && !pid) {
          pid = Number(match[1]);
          loading();
        }
      },
      protocolInput,
      protocolOutput: new PassThrough(),
    });
    await started;
    // Past the limit, then a tail and the end: the end can never be read while the input is paused.
    protocolInput.end(Buffer.alloc(MAX_STDIO_FRAME + 1024, 0x20));
    expect(await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), STDIN_EOF_LOAD_GRACE_MS + 1_500))])).toBe("still loading");
    controller.abort();
    expect(await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), LOADER_KILL_GRACE_MS + 3_000))])).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }, 30_000);

  it("refuses with exit 2, never pausing it, a stdio input another reader joins after stdio was confirmed, before or after the read-ahead limit", async () => {
    const dir = await configDir("apifn-mcp-read-ahead-shared-", `export default { router: "./slow.ts" };\n`);
    await writeFile(path.join(dir, "slow.ts"), `await new Promise((resolve) => setTimeout(resolve, 3_000));\nexport { default } from ${JSON.stringify(ROUTER)};\n`);
    const until = async (check: () => boolean) => {
      for (let waited = 0; !check() && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    };
    for (const phase of ["before", "after"] as const) {
      const protocolInput = new PassThrough();
      let stderr = "";
      const run = runCli(["mcp", "--base-url", BASE], { cwd: dir, stdout: () => {}, stderr: (text) => (stderr += text), protocolInput, protocolOutput: new PassThrough() });
      // Stdio confirmed: the command reads ahead.
      await until(() => protocolInput.listenerCount("data") === 1);
      if (phase === "after") {
        protocolInput.write(Buffer.alloc(MAX_STDIO_FRAME + 1, 0x20));
        await until(() => protocolInput.readableFlowing === false);
        expect(protocolInput.listenerCount("data")).toBe(1);
      }
      let pauses = 0;
      let callerRead = 0;
      protocolInput.on("pause", () => pauses++);
      protocolInput.on("data", (chunk: Buffer) => (callerRead += chunk.length));
      protocolInput.resume();
      protocolInput.write(Buffer.alloc(1024 * 1024, 0x20));
      await until(() => callerRead >= 1024 * 1024);
      const code = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still loading"), LOADER_KILL_GRACE_MS + 3_000))]);
      expect({ phase, code, conflict: stderr.includes("The stdio input has another reader"), pauses, flowing: protocolInput.readableFlowing, callerRead }).toEqual({ phase, code: 2, conflict: true, pauses: 0, flowing: true, callerRead: 1024 * 1024 });
    }
  }, 40_000);

  it("refuses with exit 2, reading nothing, a stdio input that already has another reader when stdio is confirmed", async () => {
    const protocolInput = new PassThrough();
    protocolInput.on("readable", () => {});
    protocolInput.write("kept\n");
    let stderr = "";
    const code = await Promise.race([
      runCli(["mcp", "--spec", path.join(FIXTURE_DIR, "one-server.yml")], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: (text) => (stderr += text), protocolInput, protocolOutput: new PassThrough() }),
      new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000)),
    ]);
    expect({ code, conflict: stderr.includes("The stdio input has another reader"), data: String(protocolInput.read()) }).toEqual({ code: 2, conflict: true, data: "kept\n" });
  }, 20_000);

  it("refuses with exit 2 a reader the stderr callback adds while the skipped operations are reported, and a second run on an input the first still reads", async () => {
    const spec = path.join(FIXTURE_DIR, "one-server.yml");
    const logged = new PassThrough();
    let stderr = "";
    const code = await Promise.race([
      runCli(["mcp", "--base-url", BASE], {
        cwd: FIXTURE_DIR,
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
          if (text.startsWith("Skipped operations")) logged.on("data", () => {});
        },
        protocolInput: logged,
        protocolOutput: new PassThrough(),
      }),
      new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000)),
    ]);
    expect({ code, conflict: stderr.includes("The stdio input has another reader") }).toEqual({ code: 2, conflict: true });
    // The first run filled its read-ahead while its router loads: it still owns the input.
    const dir = await configDir("apifn-mcp-read-ahead-second-", `export default { router: "./slow.ts" };\n`);
    await writeFile(path.join(dir, "slow.ts"), `await new Promise((resolve) => setTimeout(resolve, 3_000));\nexport { default } from ${JSON.stringify(ROUTER)};\n`);
    const protocolInput = new PassThrough();
    const protocolOutput = new PassThrough();
    const controller = new AbortController();
    let out = "";
    protocolOutput.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (/"id":1[,}]/.test(out)) controller.abort();
    });
    const first = runCli(["mcp", "--base-url", BASE], { cwd: dir, signal: controller.signal, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
    for (let waited = 0; protocolInput.listenerCount("data") !== 1 && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    protocolInput.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })}\n`);
    protocolInput.write(`${" ".repeat(MAX_STDIO_FRAME)}\n`);
    let secondErr = "";
    const second = await Promise.race([
      runCli(["mcp", "--spec", spec], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: (text) => (secondErr += text), protocolInput, protocolOutput: new PassThrough() }),
      new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000)),
    ]);
    expect({ second, conflict: secondErr.includes("The stdio input has another reader") }).toEqual({ second: 2, conflict: true });
    // The first run still serves its own frames, in order.
    expect(await Promise.race([first, new Promise<string>((resolve) => setTimeout(() => resolve("not answered"), 15_000))])).toBe(0);
    expect(/"id":1[,}]/.test(out)).toBe(true);
  }, 40_000);

  it("refuses with exit 2 a reader another newListener hook adds as stdio is confirmed or as the transport takes the input over", async () => {
    for (const at of [1, 2]) {
      const protocolInput = new PassThrough();
      let adds = 0;
      protocolInput.on("newListener", (event) => {
        if (event === "data" && ++adds === at) protocolInput.on("data", () => {});
      });
      let stderr = "";
      const code = await Promise.race([
        runCli(["mcp", "--spec", path.join(FIXTURE_DIR, "one-server.yml")], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: (text) => (stderr += text), protocolInput, protocolOutput: new PassThrough() }),
        new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000)),
      ]);
      expect({ at, code, conflict: stderr.includes("The stdio input has another reader") }).toEqual({ at, code: 2, conflict: true });
    }
  }, 30_000);

  it("takes the input over when the transport starts, whoever paused it, and pauses it again on close only without another reader", async () => {
    const input = new PassThrough();
    input.pause();
    input.write("{}\n");
    const transport = new LineTransport(input, new PassThrough());
    await transport.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect({ flowing: input.readableFlowing, queued: input.readableLength }).toEqual({ flowing: true, queued: 0 });
    await transport.close();
    expect(input.readableFlowing).toBe(false);
    // Another reader sets the pace: start leaves its pause, and close leaves it reading.
    const reader = () => {};
    input.on("data", reader);
    const shared = new LineTransport(input, new PassThrough());
    await shared.start();
    expect(input.readableFlowing).toBe(false);
    input.resume();
    await shared.close();
    expect({ flowing: input.readableFlowing, readers: input.listenerCount("data") }).toEqual({ flowing: true, readers: 1 });
    input.off("data", reader);
    // A pipe destination's backpressure is kept.
    const source = new PassThrough();
    const slow = new Writable({ highWaterMark: 1, write: (_chunk, _encoding, callback) => setTimeout(callback, 50) });
    source.pipe(slow);
    source.write("ab");
    source.write("cd");
    await new Promise((resolve) => setImmediate(resolve));
    const piped = new LineTransport(source, new PassThrough());
    await piped.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect({ flowing: source.readableFlowing, queued: source.readableLength }).toEqual({ flowing: false, queued: 2 });
    await piped.close();
    source.unpipe(slow);
  });

  it("serves a stdio input whoever paused it, by one per-run contract: a caller's pause, an unpipe, a pause after an earlier run's setup error", async () => {
    const spec = path.join(FIXTURE_DIR, "one-server.yml");
    const frame = (id: number) => `${JSON.stringify({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } })}\n`;
    const serve = async (protocolInput: PassThrough) => {
      const protocolOutput = new PassThrough();
      const controller = new AbortController();
      let out = "";
      protocolOutput.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        if (/"id":1[,}]/.test(out)) controller.abort();
      });
      const run = runCli(["mcp", "--spec", spec], { cwd: FIXTURE_DIR, signal: controller.signal, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput });
      return { code: await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("not answered"), 10_000))]), answered: /"id":1[,}]/.test(out) };
    };
    const paused = new PassThrough();
    paused.pause();
    paused.write(frame(1));
    expect(await serve(paused)).toEqual({ code: 0, answered: true });
    // Node's unpipe() pauses the source exactly as pause() does.
    const unpiped = new PassThrough();
    const sink = new PassThrough();
    unpiped.pipe(sink);
    unpiped.unpipe(sink);
    unpiped.write(frame(1));
    expect(await serve(unpiped)).toEqual({ code: 0, answered: true });
    // An earlier run's setup error put its read-ahead back and paused the input; the caller drains and pauses it again.
    const reused = new PassThrough();
    reused.write(frame(9));
    const failed = await runCli(["mcp", "--spec", spec, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING"], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput: reused, protocolOutput: new PassThrough() });
    expect({ failed, putBack: String(reused.read()) }).toEqual({ failed: 2, putBack: frame(9) });
    reused.pause();
    reused.write(frame(1));
    expect(await serve(reused)).toEqual({ code: 0, answered: true });
  }, 40_000);

  it("exits on a setup error or a config-selected list while stdin stays open", async () => {
    const listDir = await configDir("apifn-mcp-open-stdin-", `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)}, list: true } };\n`);
    for (const [args, cwd, expected] of [
      [["mcp", "--base-url", BASE, "--header-env", "X-Other=APIFN_MCP_TEST_MISSING"], FIXTURE_DIR, 2],
      [["mcp"], listDir, 0],
    ] as const) {
      const child = spawn(process.execPath, [BIN, ...args], { cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
      children.push(child);
      const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
      const outcome = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 15_000))]);
      expect({ args, outcome }).toEqual({ args, outcome: expected });
    }
  }, 40_000);

  it("answers the frames a client writes while the config is still loading", async () => {
    const dir = await configDir("apifn-mcp-early-frames-", `await new Promise((resolve) => setTimeout(resolve, 1_000));\nexport default {};\n`);
    const child = spawn(process.execPath, [BIN, "mcp", "--spec", path.join(FIXTURE_DIR, "one-server.yml")], { cwd: dir, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let stdout = "";
    const answered = new Promise<void>((resolve) =>
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
        if (stdout.includes('"id":2')) resolve();
      })
    );
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } };
    // Split across writes, the second frame in the same chunk as the end of the first.
    const frames = `${JSON.stringify(initialize)}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`;
    child.stdin.write(frames.slice(0, 20));
    child.stdin.write(frames.slice(20));
    await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, 15_000))]);
    const responses = stdout.trim().split("\n").map((line) => JSON.parse(line) as { id?: number });
    expect(responses.map((response) => response.id)).toEqual([1, 2]);
    child.stdin.end();
    expect(await new Promise((resolve) => child.on("exit", resolve))).toBe(0);
  }, 30_000);

  it("settles at once on a protocol input without autoDestroy that errored before the command started", async () => {
    const protocolInput = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback(new Error("test write failed")), autoDestroy: false });
    const swallow = () => {};
    protocolInput.on("error", swallow);
    protocolInput.write("x");
    await new Promise((resolve) => setImmediate(resolve));
    protocolInput.off("error", swallow);
    expect({ errored: Boolean(protocolInput.errored), destroyed: protocolInput.destroyed }).toEqual({ errored: true, destroyed: false });
    const run = runCli(["mcp", "--spec", path.join(FIXTURE_DIR, "one-server.yml")], { cwd: FIXTURE_DIR, stdout: () => {}, stderr: () => {}, protocolInput, protocolOutput: new PassThrough() });
    const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000))]);
    expect(outcome).toBe(0);
    expect(["data", "error", "end", "close"].map((event) => protocolInput.listenerCount(event))).toEqual([0, 0, 0, 0]);
  }, 30_000);

  it("still lists or serves HTTP when the config selects that mode and the protocol streams fail while it loads", async () => {
    for (const mode of ["list: true", "http: 0"]) {
      const dir = await configDir(
        "apifn-mcp-config-mode-",
        `console.error("config loading");\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\n` +
          `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)}, ${mode} } };\n`
      );
      const protocolInput = new PassThrough();
      const protocolOutput = new PassThrough();
      const controller = new AbortController();
      let stdout = "";
      let stderr = "";
      const run = runCli(["mcp"], {
        cwd: dir,
        signal: controller.signal,
        stdout: (text) => (stdout += text),
        stderr: (text) => {
          stderr += text;
          if (stderr.includes("config loading") && !protocolInput.destroyed) {
            protocolInput.destroy(new Error("test protocol input failed"));
            protocolOutput.destroy();
          }
          if (stderr.includes("MCP server listening")) controller.abort();
        },
        protocolInput,
        protocolOutput,
      });
      const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 20_000))]);
      expect({ mode, outcome }).toEqual({ mode, outcome: 0 });
      if (mode === "list: true") expect(stdout).toMatch(/^Tools \(/);
      else expect(stderr).toContain("MCP server listening on http://127.0.0.1:");
    }
  }, 60_000);

  it("returns at once when its protocol input closes while the config loads", async () => {
    const dir = await configDir(
      "apifn-mcp-input-close-",
      `console.error("config loading");\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const protocolInput = new PassThrough();
    // An output whose destroy(error) completes only after the command has returned.
    const protocolOutput = new Writable({ write: (_chunk, _encoding, callback) => callback(), destroy: (error, callback) => void setTimeout(() => callback(error), 3_000) });
    const outputClosed = new Promise((resolve) => protocolOutput.once("close", resolve));
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      let stderr = "";
      const run = runCli(["mcp"], {
        cwd: dir,
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
          if (stderr.includes("config loading") && !protocolOutput.destroyed) {
            protocolOutput.destroy(new Error("test protocol output failed late"));
            // A stream that reports close without being destroyed or ended.
            protocolInput.emit("close");
          }
        },
        protocolInput,
        protocolOutput,
      });
      const outcome = await Promise.race([run, new Promise<string>((resolve) => setTimeout(() => resolve("still serving"), 10_000))]);
      expect(outcome).toBe(0);
      expect(["error", "end", "close", "data"].map((event) => protocolInput.listenerCount(event))).toEqual([0, 0, 0, 0]);
      await outputClosed;
      expect(uncaught).toEqual([]);
      expect(protocolOutput.listenerCount("error")).toBe(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 30_000);

  it("leaves no uncaught error when the input is destroyed with an error just before the transport closes", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      // A default destroy, and an asynchronous one on a stream that never emits close.
      const late = () => new Readable({ read() {}, emitClose: false, destroy: (error, callback) => void setTimeout(() => callback(error), 20) });
      for (const [input, error] of [[new PassThrough(), true], [late(), true], [late(), false]] as const) {
        const transport = new LineTransport(input, new PassThrough());
        await transport.start();
        // A clean destroy of an emitClose:false stream emits nothing: its sink must still go.
        input.destroy(error ? new Error("test destroy before close") : undefined);
        await transport.close();
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(uncaught).toEqual([]);
        expect([input.listenerCount("error"), input.listenerCount("close")]).toEqual([0, 0]);
      }
      // An input without autoDestroy whose write fails: errored, not destroyed, its error a tick later.
      const duplex = new Duplex({ read() {}, write: (_chunk, _encoding, callback) => callback(new Error("test write failed")), autoDestroy: false });
      const transport = new LineTransport(duplex, new PassThrough());
      await transport.start();
      duplex.write("x");
      await transport.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(uncaught).toEqual([]);
      expect(duplex.listenerCount("error")).toBe(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("removes its stdio watcher when aborted before or while the config loads, leaving shared streams as they were", async () => {
    const dir = await configDir(
      "apifn-mcp-abort-watch-",
      `console.error("config loading");\nawait new Promise((resolve) => setTimeout(resolve, 1_000));\n` +
        `export default { router: ${JSON.stringify(ROUTER)}, mcp: { baseUrl: ${JSON.stringify(BASE)} } };\n`
    );
    const protocolInput = new PassThrough();
    const protocolOutput = new PassThrough();
    const counts = () => [
      ...["error", "end", "close", "data"].map((event) => protocolInput.listenerCount(event)),
      ...["error", "close", "finish"].map((event) => protocolOutput.listenerCount(event)),
    ];
    const baseline = counts();
    const warnings: string[] = [];
    const onWarning = (warning: Error) => warnings.push(warning.name);
    process.on("warning", onWarning);
    try {
      for (let round = 0; round < 12; round += 1) {
        const controller = new AbortController();
        const during = round % 2 === 1;
        if (!during) controller.abort();
        let stderr = "";
        const code = await runCli(["mcp"], {
          cwd: dir,
          signal: controller.signal,
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
            if (during && stderr.includes("config loading")) controller.abort();
          },
          protocolInput,
          protocolOutput,
        });
        expect({ round, code, counts: counts() }).toEqual({ round, code: 0, counts: baseline });
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(warnings.filter((name) => name === "MaxListenersExceededWarning")).toEqual([]);
    } finally {
      process.off("warning", onWarning);
    }
  }, 90_000);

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

  it("fails a document the IPC channel would change instead of serving what it became", async () => {
    const spec = (security: string) =>
      `openapi: 3.1.0\ninfo: { title: Omap API, version: 1.0.0 }\nservers: [{ url: "https://api.example.test" }]\n` +
      `components: { securitySchemes: { keyAuth: { type: apiKey, in: header, name: X-Key } } }\n${security}` +
      `paths:\n  /secret:\n    get:\n      operationId: getSecret\n      responses: { "200": { description: Secret } }\n`;
    const dir = await tempDir("apifn-mcp-omap-");
    await writeFile(path.join(dir, "omap.yml"), spec("security:\n  - !!omap [ { keyAuth: [] } ]\n"));
    await writeFile(path.join(dir, "plain.yml"), spec("security:\n  - { keyAuth: [] }\n"));
    const listed = await runSplit(["mcp", "--spec", "plain.yml", "--list"], dir);
    expect({ code: listed.code, stdout: listed.stdout }).toEqual({ code: 0, stdout: expect.stringMatching(/^Tools \(1\):\n {2}getSecret/) });
    // A !!omap requirement is a Map, which JSON over IPC turned into {} (anonymous): exit 2, in list and stdio mode.
    const omapList = await runSplit(["mcp", "--spec", "omap.yml", "--list"], dir);
    expect({ code: omapList.code, stdout: omapList.stdout }).toEqual({ code: 2, stdout: "" });
    expect(omapList.stderr).toContain("omap.yml is not plain data: $.security[0] is a Map, not a plain object");
    const protocolOutput = new PassThrough();
    let frames = "";
    protocolOutput.on("data", (chunk: Buffer) => (frames += chunk.toString()));
    const omapStdio = await runCli(["mcp", "--spec", "omap.yml"], { cwd: dir, stdout: () => {}, stderr: () => {}, protocolInput: new PassThrough(), protocolOutput });
    expect({ code: omapStdio, frames }).toEqual({ code: 2, frames: "" });
  }, 60_000);

  it("refuses route or config security the generator would drop or rewrite instead of serving the operation as anonymous", async () => {
    const dir = await tempDir("apifn-mcp-route-security-");
    const router = (security: string) =>
      `export default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), ` +
      `meta: { operationId: "getSecret", security: ${security}, responses: { 200: { description: "Secret" } } } }] };\n`;
    await writeFile(path.join(dir, "valid.ts"), router(`[{ keyAuth: [] }]`));
    // The generator copies only a truthy length (an object has none) and turns a Map into {}.
    await writeFile(path.join(dir, "object.ts"), router(`{ keyAuth: [] }`));
    await writeFile(path.join(dir, "map.ts"), router(`[new Map([["keyAuth", []]])]`));
    await writeFile(path.join(dir, "undefined-scopes.ts"), router(`[{ keyAuth: undefined }]`));
    await writeFile(path.join(dir, "null-map.ts"), router(`[Object.setPrototypeOf(new Map([["keyAuth", []]]), null)]`));
    // Router code may run while the document is generated (a getter inside a response, say), never
    // while the routes are read: a getter, a Proxy or an inherited field on a route or its meta fails.
    const lateDescription = (effect: string, label: string) => `{ 200: { get description() { ${effect}; return "${label}"; } } }`;
    // An array meta (never read for a descriptor) that a later route's response gives security.
    await writeFile(
      path.join(dir, "late-array.ts"),
      `const first = [];\nconst later = { operationId: "getB", responses: ${lateDescription("first.security = [{ keyAuth: [] }]", "B")} };\n` +
        `export default { getRoutes: () => [{ method: "GET", path: "/a", handler: async () => Response.json({}), meta: first }, { method: "GET", path: "/b", handler: async () => Response.json({}), meta: later }] };\n`
    );
    // A meta checked without security that its response gives one while the document is built.
    await writeFile(
      path.join(dir, "late.ts"),
      `const meta = { operationId: "getSecret", responses: ${lateDescription("meta.security = [{ keyAuth: [] }]", "Secret")} };\n` +
        `export default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), meta }] };\n`
    );
    // A checked meta whose response removes its security while the document is built: served as checked.
    await writeFile(
      path.join(dir, "late-delete.ts"),
      `const meta = { operationId: "getSecret", security: [{ keyAuth: [] }], responses: ${lateDescription("delete meta.security", "Secret")} };\n` +
        `export default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), meta }] };\n`
    );
    // Router code inside the document runs once: checking the generated security reads no response again.
    await writeFile(
      path.join(dir, "read-once.ts"),
      `let reads = 0;\nconst meta = { operationId: "getSecret", security: [{ keyAuth: [] }], responses: ${lateDescription('if (++reads > 1) throw new Error("read twice")', "Secret")} };\n` +
        `export default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), meta }] };\n`
    );
    const securedRoute = (routePath: string, meta: string) => `{ method: "GET", path: "${routePath}", handler: async () => Response.json({}), meta: ${meta} }`;
    const accessorRouters: Array<[string, string, string]> = [
      [
        "responses-getter.ts",
        `const meta = { operationId: "getSecret", security: [{ keyAuth: [] }], get responses() { delete meta.security; return { 200: { description: "Secret" } }; } };\n` +
          `export default { getRoutes: () => [${securedRoute("/secret", "meta")}] };\n`,
        "Route GET /secret: meta: responses is a getter or setter; use a data property",
      ],
      [
        "cross-route.ts",
        `const a = { operationId: "getA", security: [{ keyAuth: [] }], responses: { 200: { description: "A" } } };\n` +
          `const b = { operationId: "getB", get responses() { delete a.security; return { 200: { description: "B" } }; } };\n` +
          `export default { getRoutes: () => [${securedRoute("/a", "a")}, ${securedRoute("/b", "b")}] };\n`,
        "Route GET /b: meta: responses is a getter or setter",
      ],
      [
        "inherited.ts",
        `const meta = Object.assign(Object.create({ security: [{ keyAuth: [] }] }), { operationId: "getSecret" });\nexport default { getRoutes: () => [${securedRoute("/secret", "meta")}] };\n`,
        "Route GET /secret: meta: security is inherited; declare it on the object itself",
      ],
      [
        "proxy-prototype.ts",
        `const meta = Object.setPrototypeOf({ operationId: "getSecret" }, new Proxy({}, {}));\nexport default { getRoutes: () => [${securedRoute("/secret", "meta")}] };\n`,
        "Route GET /secret: meta inherits from a Proxy",
      ],
      [
        "route-getter.ts",
        `export default { getRoutes: () => [{ method: "GET", path: "/secret", get meta() { return { operationId: "getSecret" }; } }] };\n`,
        "getRoutes()[0]: meta is a getter or setter",
      ],
      [
        "own-iterator.ts",
        `const routes = [${securedRoute("/secret", `{ operationId: "getSecret" }`)}];\nroutes[Symbol.iterator] = function* () { yield { ...routes[0], meta: { operationId: "getSecret", security: [{ keyAuth: [] }] } }; };\nexport default { getRoutes: () => routes };\n`,
        "The router's getRoutes() must return a plain array",
      ],
      [
        "iterable.ts",
        `export default { getRoutes: () => new Set([${securedRoute("/secret", `{ operationId: "getSecret" }`)}]) };\n`,
        "The router's getRoutes() must return a plain array",
      ],
    ];
    for (const [file, source] of accessorRouters) await writeFile(path.join(dir, file), source);
    // A router that answers differently on a later read: the document is built from the checked first read.
    const secured = `{ method: "GET", path: "/secret", handler: async () => Response.json({}), meta: { operationId: "getSecret", security: [{ keyAuth: [] }], responses: { 200: { description: "Secret" } } } }`;
    await writeFile(path.join(dir, "reread.ts"), `let reads = 0;\nexport default { getRoutes: () => (reads++ === 0 ? [${secured}] : [{ ...${secured}, meta: { operationId: "getSecret", responses: { 200: { description: "Secret" } } } }]) };\n`);
    await writeFile(
      path.join(dir, "getter.ts"),
      `let reads = 0;\nexport default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), ` +
        `meta: { operationId: "getSecret", get security() { return reads++ === 0 ? [{ keyAuth: [] }] : undefined; }, responses: { 200: { description: "Secret" } } } }] };\n`
    );
    // The introspector reads a descriptor only from a non-array object, so an array or function
    // meta would lose its security.
    const otherMeta = (meta: string) =>
      `export default { getRoutes: () => [{ method: "GET", path: "/secret", handler: async () => Response.json({}), meta: ${meta} }] };\n`;
    await writeFile(path.join(dir, "array-meta.ts"), otherMeta(`Object.assign([], { operationId: "getSecret", security: [{ keyAuth: [] }] })`));
    await writeFile(path.join(dir, "function-meta.ts"), otherMeta(`Object.assign(() => {}, { operationId: "getSecret", security: [{ keyAuth: [] }] })`));
    // The router generator never applies config openapi.security: even the valid shape would vanish.
    const configured = await configDir("apifn-mcp-config-security-", `export default { openapi: { security: [{ keyAuth: [] }] } };\n`);
    const configuredObject = await configDir("apifn-mcp-config-security-object-", `export default { openapi: { security: { keyAuth: [] } } };\n`);

    // A well-formed requirement reaches mcpFn as written: it names a scheme the router's document
    // does not define, so mcpFn skips the operation rather than serving it as anonymous.
    for (const file of ["valid.ts", "reread.ts", "late-delete.ts", "read-once.ts"]) {
      const valid = await runSplit(["mcp", file, "--base-url", BASE, "--list"], dir);
      expect({ file, code: valid.code }).toEqual({ file, code: 0 });
      expect(valid.stdout).toMatch(/^Tools \(0\):\n/);
      expect(valid.stdout).toMatch(/GET \/secret \(getSecret\): \[unsupported-by-executor\] the security scheme "keyAuth"/);
    }

    for (const [argv, cwd, message] of [
      [["mcp", "object.ts"], dir, "Route GET /secret (getSecret): security must be a list of security requirements"],
      [["mcp", "map.ts"], dir, "Route GET /secret (getSecret): security[0] is a Map, not a plain object"],
      [["mcp", "getter.ts"], dir, "Route GET /secret: meta: security is a getter or setter"],
      ...accessorRouters.map(([file, , message]) => [["mcp", file], dir, message] as const),
      [["mcp", "undefined-scopes.ts"], dir, "Route GET /secret (getSecret): security[0].keyAuth must be a list of scope strings"],
      [["mcp", "null-map.ts"], dir, "Route GET /secret (getSecret): security[0] is a Map, not plain data"],
      [["mcp", "late.ts"], dir, "Route GET /secret: its meta gained security while the document was built"],
      [["mcp", "late-array.ts"], dir, "Route GET /a: its meta gained security while the document was built"],
      [["mcp", "array-meta.ts"], dir, "Route GET /secret (getSecret): meta is an array, so its security is not read"],
      [["mcp", "function-meta.ts"], dir, "Route GET /secret (getSecret): meta is a function, so its security is not read"],
      [["mcp", path.join(dir, "valid.ts")], configured, "Config field openapi.security is not applied to router documents"],
      [["mcp", path.join(dir, "valid.ts")], configuredObject, "Config field openapi.security is not applied to router documents"],
    ] as const) {
      const listed = await runSplit([...argv, "--base-url", BASE, "--list"], cwd);
      expect({ argv, code: listed.code, stdout: listed.stdout }).toEqual({ argv, code: 2, stdout: "" });
      expect(listed.stderr).toContain(message);
      const protocolOutput = new PassThrough();
      let frames = "";
      protocolOutput.on("data", (chunk: Buffer) => (frames += chunk.toString()));
      let stderr = "";
      const code = await runCli([...argv, "--base-url", BASE], { cwd, stdout: () => {}, stderr: (text) => (stderr += text), protocolInput: new PassThrough(), protocolOutput });
      expect({ argv, code, frames }).toEqual({ argv, code: 2, frames: "" });
      expect(stderr).toContain(message);
    }
  }, 90_000);

  it("reports a trial parse cac throws on through the guarded parse, not a rejection", async () => {
    const result = await runCaptured(["--no-_", "mcp"]);
    expect(result.code).not.toBe(0);
  });
});
