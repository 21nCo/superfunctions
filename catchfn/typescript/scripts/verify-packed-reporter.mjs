#!/usr/bin/env node
// Installs the packed catchfn offline into two clean consumers outside the
// repository: one without `@watchfn/browser`, where the root entry must load
// and type-check, and one with it, where `catchfn/reporter` must deliver a
// report. Uses the dist that verify-packed.mjs builds just before this runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dependencies from "./assert-packed-dependencies.cjs";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(packageDir, "package.json"));
const workdir = realpathSync(mkdtempSync(path.join(tmpdir(), "catchfn-reporter-")));
function exec(command, args, cwd) {
  const shell = process.platform === "win32" && command === "npm";
  return execFileSync(command, shell ? args.map((arg) => `"${arg}"`) : args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], shell });
}

// npm prints an array or, in newer versions, an object keyed by package name.
const pack = (directory) => path.join(workdir, Object.values(JSON.parse(exec("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", workdir], directory)))[0].filename);

function consumer(name, tarballs, files) {
  const directory = path.join(workdir, name);
  mkdirSync(directory);
  const compilerOptions = { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022", "DOM"], types: [], strict: true, noEmit: true };
  const all = { "package.json": JSON.stringify({ name, private: true, type: "module" }), "tsconfig.json": JSON.stringify({ compilerOptions, include: ["*.ts", "*.cts"] }), ...files };
  for (const [file, content] of Object.entries(all)) writeFileSync(path.join(directory, file), content);
  exec("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs], directory);
  if (name === "without-watchfn") {
    assert.throws(() => lstatSync(path.join(directory, "node_modules/@watchfn")), { code: "ENOENT" }, "Installing CatchFn alone must leave the @watchfn scope absent.");
  }
  for (const file of Object.keys(files).filter((file) => /js$/.test(file))) exec(process.execPath, [file], directory);
  exec(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "."], directory);
  console.log(`${name}: ok`);
}

const deliver = `
  const envelopes = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/ingest") return response.writeHead(404).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    envelopes.push(...JSON.parse(Buffer.concat(chunks)));
    response.writeHead(202).end();
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const endpoint = "http://127.0.0.1:" + server.address().port + "/ingest";
    const original = console.info;
    const outer = new ConsoleCollector();
    outer.start();
    const reporter = catchFn({ name: "packed", enableConsoleCapture: true, watch: { endpoint, retries: 0, timeoutMs: 5_000 } });
    console.info("test-private-value");
    // Both entries share one set of console wrappers, so stopping in either order restores the original.
    outer.stop();
    reporter.stop();
    assert.equal(console.info, original);
    const report = await reporter.captureBug({ title: "Packed", metadata: { password: "test-private-value" } });
    assert.equal(report.delivery, "sent");
    assert.equal(envelopes.length, 1);
    assert.equal(envelopes[0].id, report.id);
    assert.equal(envelopes[0].type, "bug_report");
    assert.equal(envelopes[0].context.console[0].argumentCount, 1);
    assert.ok(!JSON.stringify(envelopes).includes("test-private-value"));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
`;

try {
  const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  dependencies.assertPackedDependencies(manifest);
  const catchfn = pack(packageDir);
  const watchfn = pack(realpathSync(path.dirname(path.dirname(require.resolve("@watchfn/browser")))));

  consumer("without-watchfn", [catchfn], {
    "main.mjs": `
      import assert from "node:assert/strict";
      import { ConsoleCollector } from "catchfn";
      assert.equal(typeof ConsoleCollector, "function");
    `,
    "main.cjs": `require("node:assert/strict").equal(typeof require("catchfn").ConsoleCollector, "function");`,
    "typed.ts": `import { ConsoleCollector, type EvidenceEvent } from "catchfn"; export const events: EvidenceEvent[] = new ConsoleCollector().collect();`,
  });
  const typed = `
    import { catchFn, CatchFnDeliveryError, type BugReportEvent } from "catchfn/reporter";
    const reporter = catchFn({ name: "typed", watch: { endpoint: "https://watch.example/ingest" }, issueStatus: { enabled: true } });
    export const sent: Promise<BugReportEvent> = reporter.captureBug({ title: "Typed" });
    export const retry = (error: unknown) => (error instanceof CatchFnDeliveryError && error.retryable ? error.retry() : undefined);
  `;
  consumer("with-watchfn", [catchfn, watchfn], {
    "main.mjs": `import assert from "node:assert/strict"; import { createServer } from "node:http"; import { ConsoleCollector } from "catchfn"; import { catchFn } from "catchfn/reporter"; ${deliver}`,
    "main.cjs": `const assert = require("node:assert/strict"); const { createServer } = require("node:http"); const { ConsoleCollector } = require("catchfn"); const { catchFn } = require("catchfn/reporter"); (async () => { ${deliver} })();`,
    "typed.ts": typed,
    "typed.cts": typed,
  });

  // A browser bundle resolves everything without Node built-ins.
  const { build } = require("esbuild");
  await build({
    stdin: { contents: `import { catchFn } from "catchfn/reporter"; catchFn({ name: "browser" });`, resolveDir: path.join(workdir, "with-watchfn") },
    bundle: true, platform: "browser", format: "esm", write: false, logLevel: "error",
  });
  console.log("PACKED_REPORTER_OK");
} finally {
  rmSync(workdir, { recursive: true, force: true });
}
