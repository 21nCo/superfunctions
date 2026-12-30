#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const repoRoot = process.cwd();
const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
if (nodeMajor < 22) {
  console.error(
    JSON.stringify({
      ok: false,
      error: `npm run gate:mcpfn-release requires Node.js 22 or newer for the official conformance runner; current runtime is ${process.versions.node}`,
    }),
  );
  process.exit(1);
}

const temporaryRoot = mkdtempSync(path.join(tmpdir(), "mcpfn-release-"));
const candidateManifest = path.join(temporaryRoot, "calculator.manifest.json");
const scenarioReport = path.join(temporaryRoot, "calculator.report.json");
const results = [];
const STEP_OUTPUT_LIMIT = 256 * 1024 * 1024;

function run(name, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: {
      ...process.env,
      PATH: [path.dirname(process.execPath), process.env.PATH]
        .filter(Boolean)
        .join(path.delimiter),
    },
    stdio: "pipe",
    encoding: "utf8",
    shell: false,
    // The 1 MiB default kills verbose steps (the datafn server test lanes print
    // close to it) with ENOBUFS and reports them as an ordinary failure.
    maxBuffer: STEP_OUTPUT_LIMIT,
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  const record = {
    name,
    command: [command, ...args].join(" "),
    ok: result.status === 0 && !result.error,
    pid: result.pid ?? null,
    status: result.status,
    signal: result.signal,
    error: result.error ? (result.error.code ?? result.error.message) : null,
    stdout: result.stdout?.trim() ?? "",
    stderr: result.stderr?.trim() ?? "",
  };
  results.push(record);
  if (!record.ok) {
    const cause = [
      `status ${record.status}`,
      record.signal ? `signal ${record.signal}` : "",
      record.error ? `error ${record.error}` : "",
      `pid ${record.pid}`,
    ].filter(Boolean).join(", ");
    throw new Error(`${name} failed (${cause})\n${record.stdout}\n${record.stderr}`);
  }
  return record;
}

// A step must be able to print more than the 1 MiB spawnSync default and still
// pass with its whole output captured.
function verifyLargeStepOutput() {
  const bytes = 2 * 1024 * 1024;
  const record = run("gate:large-output-capture", process.execPath, [
    "-e",
    `process.stdout.write("x".repeat(${bytes}))`,
  ]);
  if (record.stdout.length !== bytes) {
    record.ok = false;
    throw new Error(`gate:large-output-capture captured ${record.stdout.length} of ${bytes} bytes`);
  }
}

function npmStep(name, args, options) {
  return run(name, process.platform === "win32" ? "npm.cmd" : "npm", args, options);
}

function packageVersion(packagePath) {
  return JSON.parse(
    readFileSync(path.join(repoRoot, packagePath, "package.json"), "utf8"),
  ).version;
}

function verifyMcpSdkSecurityPolicy() {
  // Exact SDK pins per package (MCP-13). Core and auth bundle the SDK into
  // their dist, so every McpFn package moves to the same patched release.
  const expectedVersions = {
    "mcpfn/core": "1.32.2",
    "mcpfn/client": "1.32.2",
    "mcpfn/auth": "1.32.2",
    "mcpfn/testing": "1.32.2",
    "mcpfn/inspector": "1.32.2",
    "mcpfn/cli": "1.32.2",
  };
  const expectedOverrides = {
    "fast-uri": "3.1.9",
    nanoid: "3.3.18",
  };
  const resolvedVersions = Object.fromEntries(
    Object.keys(expectedVersions).map((packagePath) => {
      const manifest = JSON.parse(
        readFileSync(path.join(repoRoot, packagePath, "package.json"), "utf8"),
      );
      return [packagePath, manifest.dependencies?.["@modelcontextprotocol/sdk"]];
    }),
  );
  const mismatches = Object.entries(resolvedVersions).filter(
    ([packagePath, version]) => version !== expectedVersions[packagePath],
  );
  const rootManifest = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  const resolvedOverrides = Object.fromEntries(
    Object.keys(expectedOverrides).map((name) => [name, rootManifest.overrides?.[name]]),
  );
  const overrideMismatches = Object.entries(expectedOverrides).filter(
    ([name, version]) => resolvedOverrides[name] !== version,
  );
  const ok = mismatches.length === 0 && overrideMismatches.length === 0;
  results.push({
    name: "dependencies:mcp-sdk-security-policy",
    command: "internal MCP SDK security version check",
    ok,
    status: ok ? 0 : 1,
    stdout: JSON.stringify({
      expectedVersions,
      resolvedVersions,
      expectedOverrides,
      resolvedOverrides,
    }),
    stderr: "",
  });
  if (!ok) {
    throw new Error(
      `McpFn dependency security policy failed: ${JSON.stringify({ mismatches, overrideMismatches })}`,
    );
  }
}

// Semver order on major.minor.patch; a prerelease sorts below its release
// (2.1.3-beta.1 < 2.1.3), so a prerelease of a fixed version still fails.
function compareVersions(left, right) {
  const [leftCore, leftPre] = left.split(/-(.*)/s);
  const [rightCore, rightPre] = right.split(/-(.*)/s);
  const a = leftCore.split(".").map(Number);
  const b = rightCore.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  if (leftPre && !rightPre) return -1;
  if (!leftPre && rightPre) return 1;
  return 0;
}

// Version policy for the McpFn dependency graph in the workspace lockfile
// (MCP-13). @hono/node-server 2.1.11 is the first release without
// GHSA-rmxm-3fg6-px4f, GHSA-8wcc-wqxr-28qp and GHSA-qhm2-7mpr-ghjp. Each
// SDK-dependent McpFn package declares it as a devDependency, so npm nests that
// copy next to the package's SDK (D3: no root override). This covers the
// workspace only: the SDK's own range (^1.19.9 || ^2.0.5) lets a consumer
// resolve 1.19.x on Node 18 or keep an older 2.x from its lockfile; that
// consumer gap and the Node engine floor are tracked in MCP-22.
const MCPFN_DEPENDENCY_POLICIES = {
  "@modelcontextprotocol/sdk": (version) => version === "1.32.2",
  "fast-uri": (version) => version === "3.1.9",
  "@hono/node-server": (version) => compareVersions(version, "2.1.11") >= 0,
};

// Resolves `name` from lockfile location `from` the way Node walks node_modules.
function resolveLockEntry(packages, from, name) {
  let base = from;
  for (;;) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!base) return undefined;
    const nested = base.lastIndexOf("/node_modules/");
    if (nested >= 0) base = base.slice(0, nested);
    else if (base.startsWith("node_modules/")) base = "";
    else base = base.includes("/") ? base.slice(0, base.lastIndexOf("/")) : "";
  }
}

// Walks package-lock.json from every McpFn workspace (dependencies, dev and
// peer dependencies, following workspace links) and checks each reachable copy
// of the packages in MCPFN_DEPENDENCY_POLICIES.
function walkMcpfnLockGraph(packages, workspaces) {
  const resolved = {};
  const violations = [];
  const visited = new Set();
  const queue = workspaces.map((location) => ({ location, root: true }));
  while (queue.length > 0) {
    const next = queue.shift();
    const link = packages[next.location];
    const { location, root } = link?.link ? { location: link.resolved, root: true } : next;
    const entry = packages[location];
    if (!entry || visited.has(location)) continue;
    visited.add(location);
    const names = new Set([
      ...Object.keys(entry.dependencies ?? {}),
      ...Object.keys(entry.optionalDependencies ?? {}),
      ...Object.keys(entry.peerDependencies ?? {}),
      ...(root ? Object.keys(entry.devDependencies ?? {}) : []),
    ]);
    for (const name of names) {
      const target = resolveLockEntry(packages, location, name);
      if (!target) continue;
      const policy = MCPFN_DEPENDENCY_POLICIES[name];
      if (policy) {
        const version = packages[target].version;
        resolved[name] ??= {};
        resolved[name][target] = version;
        if (!policy(version)) violations.push({ name, from: location, target, version });
      }
      queue.push({ location: target, root: false });
    }
  }
  return { resolved, violations };
}

// Every workspace in the repository that depends directly on an McpFn
// workspace package must link that workspace. An exact pin on an older version
// (for example "@mcpfn/core": "0.0.6" after core moved to 0.0.7) silently
// installs the published copy, with its older bundled SDK, instead.
function unlinkedMcpfnDependents(packages) {
  const isWorkspace = (location) => location && !location.includes("node_modules/");
  const mcpfnWorkspaces = new Set(
    Object.entries(packages)
      .filter(([location, entry]) => isWorkspace(location) && entry.name?.startsWith("@mcpfn/"))
      .map(([, entry]) => entry.name),
  );
  const unlinked = [];
  for (const [location, entry] of Object.entries(packages).filter(([location]) => isWorkspace(location))) {
    const ranges = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
      .flatMap((field) => Object.entries(entry[field] ?? {}))
      .filter(([name]) => mcpfnWorkspaces.has(name));
    for (const [name, range] of ranges) {
      const target = resolveLockEntry(packages, location, name);
      if (!target || !packages[target].link) {
        unlinked.push({ from: location, name, range, target, version: target ? packages[target].version : undefined });
      }
    }
  }
  return unlinked;
}

function verifyMcpfnLockfileResolution() {
  const workspaces = [
    "mcpfn/core",
    "mcpfn/auth",
    "mcpfn/client",
    "mcpfn/cli",
    "mcpfn/testing",
    "mcpfn/inspector",
    "mcpfn/datafn",
  ];
  const lock = JSON.parse(readFileSync(path.join(repoRoot, "package-lock.json"), "utf8"));
  const packages = lock.packages ?? {};
  const { resolved, violations } = walkMcpfnLockGraph(packages, workspaces);
  const missing = Object.keys(MCPFN_DEPENDENCY_POLICIES).filter((name) => !resolved[name]);
  const unlinked = unlinkedMcpfnDependents(packages);
  const ok = violations.length === 0 && missing.length === 0 && unlinked.length === 0;
  results.push({
    name: "dependencies:mcpfn-lockfile-resolution",
    command: "internal package-lock.json resolution check for McpFn workspaces",
    ok,
    status: ok ? 0 : 1,
    stdout: JSON.stringify({ resolved, violations, missing, unlinked }),
    stderr: "",
  });
  if (!ok) {
    throw new Error(
      `McpFn lockfile resolution failed: ${JSON.stringify({ violations, missing, unlinked })}`,
    );
  }
}

function verifyDocumentation() {
  const files = [
    "mcpfn/README.md",
    "mcpfn/ARCHITECTURE.md",
    "mcpfn/ADOPTION.md",
    "mcpfn/TESTING.md",
    "mcpfn/MIGRATION.md",
    "mcpfn/REQUIREMENTS.md",
    "mcpfn/TEST_VECTORS.md",
    "mcpfn/ADR-0001-COMPATIBILITY.md",
    "mcpfn/core/README.md",
    "mcpfn/client/README.md",
    "mcpfn/auth/README.md",
    "mcpfn/testing/README.md",
    "mcpfn/inspector/README.md",
    "mcpfn/datafn/README.md",
    "mcpfn/cli/README.md",
  ];
  const missing = [];
  const absolutePaths = [];
  const placeholderFiles = [];
  let gateMentions = 0;
  for (const file of files) {
    let source;
    try {
      source = readFileSync(path.join(repoRoot, file), "utf8");
    } catch {
      missing.push(file);
      continue;
    }
    if (/\/Users\/|\/home\/|[A-Za-z]:\\Users\\/.test(source)) {
      absolutePaths.push(file);
    }
    if (/\b(?:TODO|FIXME|coming soon|placeholder|scaffold)\b/i.test(source)) {
      placeholderFiles.push(file);
    }
    if (source.includes("npm run gate:mcpfn-release")) gateMentions += 1;
  }
  const ok =
    missing.length === 0 &&
    absolutePaths.length === 0 &&
    placeholderFiles.length === 0 &&
    gateMentions >= 2;
  results.push({
    name: "documentation",
    command: "internal documentation inventory",
    ok,
    status: ok ? 0 : 1,
    stdout: JSON.stringify({ files, missing, absolutePaths, placeholderFiles, gateMentions }),
    stderr: "",
  });
  if (!ok) throw new Error("McpFn documentation inventory failed");
}

function verifyNamedConsumerParity() {
  const source = readFileSync(path.join(repoRoot, "mcpfn/datafn/src/adapter.ts"), "utf8");
  const queryCalls = (source.match(/options\.executor\.query\(/g) ?? []).length;
  const mutationCalls = (source.match(/options\.executor\.mutate\(/g) ?? []).length;
  const alternateNetworkWriter = /\bfetch\s*\(|https?:\/\//.test(source);
  const ok = queryCalls >= 2 && mutationCalls >= 1 && !alternateNetworkWriter;
  results.push({
    name: "named-consumer:datafn-single-writer",
    command: "internal DataFn adapter ownership check",
    ok,
    status: ok ? 0 : 1,
    stdout: JSON.stringify({
      consumer: "@mcpfn/datafn",
      queryCalls,
      mutationCalls,
      alternateNetworkWriter,
    }),
    stderr: "",
  });
  if (!ok) throw new Error("Named DataFn consumer has an unverified writer path");
}

function verifyPackage(packagePath) {
  const result = npmStep(
    `pack:${packagePath}`,
    ["pack", "--dry-run", "--json"],
    { cwd: path.join(repoRoot, packagePath) },
  );
  const packed = JSON.parse(result.stdout)[0];
  const files = new Set(packed.files.map((entry) => entry.path));
  const requiredFiles = [
    "README.md",
    "dist/index.js",
    "dist/index.cjs",
    "dist/index.d.ts",
    "dist/index.d.cts",
  ];
  if (packagePath === "mcpfn/testing") {
    requiredFiles.push(
      "dist/auth.js",
      "dist/auth.cjs",
      "dist/auth.d.ts",
      "dist/auth.d.cts",
      "dist/playwright.js",
      "dist/playwright.cjs",
      "dist/playwright.d.ts",
      "dist/playwright.d.cts",
    );
  }
  if (packagePath === "mcpfn/cli") requiredFiles.push("dist/bin.js");
  for (const required of requiredFiles) {
    if (!files.has(required)) {
      throw new Error(`${packagePath} package is missing ${required}`);
    }
  }
  if (packagePath === "mcpfn/cli") {
    const bin = packed.files.find((entry) => entry.path === "dist/bin.js");
    if (!bin || (bin.mode & 0o111) === 0) {
      throw new Error("mcpfn/cli package bin is not executable");
    }
  }
}

function verifyPackedConsumer() {
  const consumerRoot = path.join(temporaryRoot, "consumer");
  mkdirSync(consumerRoot, { recursive: true });
  writeFileSync(
    path.join(consumerRoot, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  const packagePaths = [
    "packages/auth",
    "packages/observability",
    "packages/db",
    "packages/http",
    "packages/middleware",
    "packages/oauth-storage",
    "packages/oauth-core",
    "datafn/core",
    "datafn/server",
    "mcpfn/core",
    "mcpfn/client",
    "mcpfn/auth",
    "mcpfn/testing",
    "mcpfn/inspector",
    "mcpfn/datafn",
    "mcpfn/cli",
  ];
  const tarballs = packagePaths.map((packagePath) => {
    const packed = npmStep(
      `consumer:pack:${packagePath}`,
      ["pack", "--json", "--pack-destination", temporaryRoot],
      { cwd: path.join(repoRoot, packagePath) },
    );
    return path.join(temporaryRoot, JSON.parse(packed.stdout)[0].filename);
  });
  npmStep(
    "consumer:install",
    [
      "install",
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--prefer-offline",
      "--no-audit",
      "--no-fund",
      ...tarballs,
    ],
    { cwd: consumerRoot },
  );
  const packageNames = [
    "@superfunctions/oauth-core",
    "@mcpfn/core",
    "@mcpfn/client",
    "@mcpfn/auth",
    "@mcpfn/testing",
    "@mcpfn/inspector",
    "@mcpfn/datafn",
    "@mcpfn/cli",
  ];
  run("consumer:esm-import", process.execPath, [
    "--input-type=module",
    "-e",
    `for (const name of ${JSON.stringify(packageNames)}) { const loaded = await import(name); if (!Object.keys(loaded).length) throw new Error(name + " has no exports"); }`,
  ], { cwd: consumerRoot });
  run("consumer:cjs-require", process.execPath, [
    "-e",
    `for (const name of ${JSON.stringify(packageNames)}) { const loaded = require(name); if (!Object.keys(loaded).length) throw new Error(name + " has no exports"); }`,
  ], { cwd: consumerRoot });
  run("consumer:external-harness-exports", process.execPath, [
    "--input-type=module",
    "-e",
    `const testing = await import("@mcpfn/testing"); for (const name of ["authenticatedHttpTarget", "runMcpFnTargetSuite", "createMcpFnTargetSuiteJUnit", "runAuthenticatedOfficialConformance", "createHostedAuthorizationFixtures"]) { if (typeof testing[name] !== "function") throw new Error("missing export " + name); }`,
  ], { cwd: consumerRoot });

  const stdioServer = path.join(consumerRoot, "stdio-server.mjs");
  const roundtrip = path.join(consumerRoot, "roundtrip.mjs");
  writeFileSync(stdioServer, `
import { McpFnRegistry, createMcpFnServer, structuredResult } from "@mcpfn/core";
const server = createMcpFnServer({
  info: { name: "packed-stdio", version: "1.0.0" },
  registry: new McpFnRegistry().register({
    name: "packed_sum",
    description: "Add values from an installed tarball.",
    inputSchema: { type: "object" },
    handler: async ({ left, right }) => structuredResult({ result: left + right }),
  }),
});
await server.serveStdio();
`);
  writeFileSync(roundtrip, String.raw`
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMcpFnClient, streamableHttpTarget } from "@mcpfn/client";
import { stdioTarget } from "@mcpfn/client/stdio";
import { McpFnRegistry, createMcpFnServer, structuredResult } from "@mcpfn/core";

async function call(target) {
  const client = createMcpFnClient({ target });
  await client.connect();
  try {
    const result = await client.tools.call("packed_sum", { left: 2, right: 3 });
    assert.deepEqual(result.structuredContent, { result: 5 });
  } finally {
    await client.close();
  }
}

await call(stdioTarget({ command: process.execPath, args: [${JSON.stringify(stdioServer)}] }));

const mcp = createMcpFnServer({
  info: { name: "packed-http", version: "1.0.0" },
  registry: new McpFnRegistry().register({
    name: "packed_sum",
    description: "Add values from an installed tarball.",
    inputSchema: { type: "object" },
    handler: async ({ left, right }) => structuredResult({ result: left + right }),
  }),
});
const handler = await mcp.createWebStandardHandler({ enableJsonResponse: true });
const httpServer = createServer(async (request, response) => {
  const url = new URL(request.url || "/", "http://" + request.headers.host);
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks);
  const webResponse = await handler(new Request(url, {
    method: request.method,
    headers: new Headers(Object.entries(request.headers).flatMap(([key, value]) =>
      Array.isArray(value)
        ? value.map((entry) => [key, entry])
        : value === undefined ? [] : [[key, value]]
    )),
    ...(body.length ? { body } : {}),
  }));
  response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers));
  response.end(Buffer.from(await webResponse.arrayBuffer()));
});
await new Promise((resolve, reject) => {
  httpServer.once("error", reject);
  httpServer.listen(0, "127.0.0.1", resolve);
});
try {
  const address = httpServer.address();
  await call(streamableHttpTarget("http://127.0.0.1:" + address.port + "/mcp"));
} finally {
  await mcp.close();
  await new Promise((resolve) => httpServer.close(resolve));
}
process.stdout.write(JSON.stringify({ ok: true, transports: ["stdio", "streamable-http"] }) + "\n");
`);
  run("consumer:roundtrip", process.execPath, [roundtrip], {
    cwd: consumerRoot,
    timeout: 30_000,
  });
}

try {
  verifyLargeStepOutput();
  verifyMcpSdkSecurityPolicy();
  verifyMcpfnLockfileResolution();
  for (const workspace of [
    "@superfunctions/auth",
    "@superfunctions/observability",
    "@superfunctions/db",
    "@superfunctions/oauth-storage",
  ]) {
    npmStep(`dependency:build:${workspace}`, ["run", "build", "--workspace", workspace]);
  }
  npmStep("oauth-core:typecheck", ["run", "typecheck", "--workspace", "@superfunctions/oauth-core"]);
  npmStep("oauth-core:test", ["run", "test", "--workspace", "@superfunctions/oauth-core"]);
  npmStep("oauth-core:build", ["run", "build", "--workspace", "@superfunctions/oauth-core"]);

  npmStep("core:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/core"]);
  // Build before testing core and auth: their bundled-SDK version tests read dist.
  npmStep("core:build", ["run", "build", "--workspace", "@mcpfn/core"]);
  npmStep("core:test", ["run", "test", "--workspace", "@mcpfn/core"]);
  for (const entry of ["esm", "cjs"]) {
    run(`core:built-schema-${entry}`, process.execPath, [
      "--disallow-code-generation-from-strings",
      "scripts/test-mcpfn-built-schema-entries.mjs",
      entry,
    ]);
  }

  npmStep("client:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/client"]);
  // Build before testing the client: its workerd and packed-package tests read
  // dist, and its test setup rejects a dist whose build stamp is stale.
  npmStep("client:build", ["run", "build", "--workspace", "@mcpfn/client"]);
  npmStep("client:test", ["run", "test", "--workspace", "@mcpfn/client"]);

  // The AuthFn token authority test (MCP-10) runs a real @authfn/oauth-provider,
  // and auth's typecheck covers tests/, so build it and the workspace packages
  // it resolves (auth, db, observability and oauth-storage are built above).
  for (const workspace of [
    "@superfunctions/delivery",
    "@superfunctions/http",
    "@superfunctions/http-openapi",
    "@superfunctions/middleware",
    // By path: npm reads a bare "authfn" as the authfn/ directory and would
    // build every AuthFn workspace.
    "authfn/core",
    "@authfn/oauth-provider",
  ]) {
    npmStep(`dependency:build:${workspace}`, ["run", "build", "--workspace", workspace]);
  }
  npmStep("auth:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/auth"]);
  npmStep("auth:build", ["run", "build", "--workspace", "@mcpfn/auth"]);
  npmStep("auth:test", ["run", "test", "--workspace", "@mcpfn/auth"]);

  npmStep("testing:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/testing"]);
  npmStep("testing:test", ["run", "test", "--workspace", "@mcpfn/testing"]);
  npmStep("testing:playwright", ["run", "test:playwright", "--workspace", "@mcpfn/testing"]);
  npmStep("testing:build", ["run", "build", "--workspace", "@mcpfn/testing"]);

  npmStep("inspector:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/inspector"]);
  npmStep("inspector:test", ["run", "test", "--workspace", "@mcpfn/inspector"]);
  npmStep("inspector:build", ["run", "build", "--workspace", "@mcpfn/inspector"]);
  run("packages:mixed-entry-redaction", process.execPath, [
    "scripts/test-mcpfn-mixed-entry-redaction.mjs",
  ]);

  for (const workspace of [
    "@datafn/core",
    "@superfunctions/http",
    // The Drizzle SQLite suite (__tests__/drizzle-sqlite/suite.ts, also run under
    // workerd) imports toHono from the built Hono adapter.
    "@superfunctions/http-hono",
    // Server network conformance imports the built public client.
    "@datafn/client",
  ]) {
    npmStep(`dependency:build:${workspace}`, ["run", "build", "--workspace", workspace]);
  }
  npmStep("datafn-server:typecheck", ["run", "typecheck", "--workspace", "@datafn/server"]);
  npmStep("datafn-server:test", ["run", "test", "--workspace", "@datafn/server"]);
  npmStep("datafn-server:build", ["run", "build", "--workspace", "@datafn/server"]);

  npmStep("datafn:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/datafn"]);
  npmStep("named-consumer:datafn-test", ["run", "test", "--workspace", "@mcpfn/datafn"]);
  npmStep("datafn:build", ["run", "build", "--workspace", "@mcpfn/datafn"]);

  npmStep("cli:typecheck", ["run", "typecheck", "--workspace", "@mcpfn/cli"]);
  npmStep("cli:test", ["run", "test", "--workspace", "@mcpfn/cli"]);
  npmStep("cli:build", ["run", "build", "--workspace", "@mcpfn/cli"]);

  for (const [name, packagePath, tagSlug] of [
    ["oauth-core", "packages/oauth-core", "superfunctions-oauth-core"],
    ["core", "mcpfn/core", "mcpfn-core"],
    ["client", "mcpfn/client", "mcpfn-client"],
    ["inspector", "mcpfn/inspector", "mcpfn-inspector"],
    ["auth", "mcpfn/auth", "mcpfn-auth"],
    ["testing", "mcpfn/testing", "mcpfn-testing"],
    ["datafn", "mcpfn/datafn", "mcpfn-datafn"],
    ["cli", "mcpfn/cli", "mcpfn-cli"],
    ["admin", "packages/admin", "superfunctions-admin"],
  ]) {
    run(`release-tag:${name}`, process.execPath, [
      "scripts/resolve-release-tag.mjs",
      `${tagSlug}-v${packageVersion(packagePath)}`,
    ]);
  }

  run("example:manifest", process.execPath, [
    "mcpfn/cli/dist/bin.js", "manifest", "mcpfn/examples/calculator-server.ts", "--output", candidateManifest,
  ]);
  run("example:validate", process.execPath, [
    "mcpfn/cli/dist/bin.js", "validate", "mcpfn/examples/calculator.manifest.json",
  ]);
  run("example:diff", process.execPath, [
    "mcpfn/cli/dist/bin.js", "diff", "mcpfn/examples/calculator.manifest.json", candidateManifest,
    "--fail-on-behavioral",
  ]);
  run("example:scenarios", process.execPath, [
    "mcpfn/cli/dist/bin.js", "test", "mcpfn/examples/calculator-server.ts",
    "mcpfn/examples/calculator-scenarios.ts", "--output", scenarioReport,
  ]);
  run("example:production-client", process.execPath, [
    "scripts/test-mcpfn-calculator-example.mjs",
  ], { timeout: 30_000 });
  run("example:external-authenticated-server", process.execPath, [
    "scripts/test-mcpfn-external-server.mjs",
  ], { timeout: 60_000 });
  run("official:conformance", process.execPath, ["scripts/test-mcpfn-conformance.mjs"]);
  run("cloudflare:worker-startup", process.execPath, [
    "scripts/test-mcpfn-cloudflare-worker.mjs",
  ], { timeout: 90_000 });
  // publish-tag.yml installs core and auth on their own (no root
  // node_modules) before it builds, typechecks, tests and packs them.
  run("release:isolated-pack", process.execPath, [
    "scripts/test-mcpfn-isolated-release.mjs",
  ], { timeout: 900_000 });

  const packageNames = ["@mcpfn/core", "@mcpfn/client", "@mcpfn/auth", "@mcpfn/testing", "@mcpfn/inspector", "@mcpfn/datafn", "@mcpfn/cli"];
  run("packages:esm-import", process.execPath, [
    "--input-type=module",
    "-e",
    `for (const name of ${JSON.stringify(packageNames)}) { const loaded = await import(name); if (Object.keys(loaded).length === 0) throw new Error(name + " has no ESM exports"); }`,
  ]);
  run("packages:cjs-require", process.execPath, [
    "-e",
    `for (const name of ${JSON.stringify(packageNames)}) { const loaded = require(name); if (Object.keys(loaded).length === 0) throw new Error(name + " has no CJS exports"); }`,
  ]);
  const testingSubpaths = ["@mcpfn/testing/auth", "@mcpfn/testing/playwright"];
  run("testing-subpaths:esm-import", process.execPath, [
    "--input-type=module",
    "-e",
    `for (const name of ${JSON.stringify(testingSubpaths)}) { const loaded = await import(name); if (Object.keys(loaded).length === 0) throw new Error(name + " has no ESM exports"); }`,
  ]);
  run("testing-subpaths:cjs-require", process.execPath, [
    "-e",
    `for (const name of ${JSON.stringify(testingSubpaths)}) { const loaded = require(name); if (Object.keys(loaded).length === 0) throw new Error(name + " has no CJS exports"); }`,
  ]);

  for (const packagePath of ["mcpfn/core", "mcpfn/client", "mcpfn/auth", "mcpfn/testing", "mcpfn/inspector", "mcpfn/datafn", "mcpfn/cli"]) {
    verifyPackage(packagePath);
  }
  verifyPackedConsumer();
  verifyNamedConsumerParity();
  verifyDocumentation();

  console.log(JSON.stringify({
    ok: true,
    gate: "npm run gate:mcpfn-release",
    steps: results.map(({ stdout, stderr, ...result }) => result),
  }));
} catch (error) {
  console.error(JSON.stringify({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    steps: results.map(({ stdout, stderr, ...result }) => result),
  }));
  process.exitCode = 1;
} finally {
  rmSync(temporaryRoot, { recursive: true, force: true });
}
