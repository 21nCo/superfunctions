import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const CHECK = path.join(import.meta.dirname, "function-declarations.mjs");
const LIST = "scripts/architecture/function-declarations.json";
const SYMBOL = 'Symbol.for("superfunctions.app")';
const MARK = '{ libraryName: "samplefn", packageName: "samplefn" }';
const SCHEMA = '{ version: 1, schemas: [{ modelName: "items", fields: { id: { type: "string" } } }] }';

// A package whose declaration follows the rule; `before` runs on import and `during` while the declaration is built.
const source = ({ before = "", during = "", mark = MARK, schema = `getSchema: () => (${SCHEMA}),` } = {}) => `${before}
export function samplefn(config = {}) {
  ${during}
  return { config, ${schema} createServer() {}, [${SYMBOL}]: ${mark} };
}
`;

// Runs the check on a throwaway repository with one function folder, samplefn.
async function check({ code = source(), entry = {}, manifest = {}, list = {}, folders = {}, files = {}, args = [], base } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "function-declarations-"));
  const put = (file, contents) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), typeof contents === "string" ? contents : JSON.stringify(contents));
  };
  try {
    put("superfunctions.owners.json", { paths: { ".github": "public", packages: "public", scripts: "public", samplefn: "public", ...folders } });
    const current = {
      functions: { samplefn: { declaration: { module: "samplefn", export: "samplefn" }, ...entry } }, initFunctions: {}, ...list,
    };
    put(LIST, current);
    put("samplefn/core/package.json", {
      name: "samplefn", type: "module", exports: "./dist/index.js", superfunctions: { initFunction: "samplefn" }, ...manifest,
    });
    if (code) put("samplefn/core/dist/index.js", code);
    for (const [file, contents] of Object.entries(files)) put(file, contents);
    if (base) {
      const git = (...command) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...command], { cwd: root });
      put(LIST, base);
      git("init", "--quiet");
      git("add", LIST);
      git("commit", "--quiet", "-m", "base");
      put(LIST, current);
      args = [...args, "--base=HEAD"];
    }
    const run = spawn(process.execPath, [CHECK, `--root=${root}`, ...args]);
    let output = "";
    for (const stream of [run.stdout, run.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
    const [status] = await once(run, "close");
    return { status, output };
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

const passes = async (options, pattern) => {
  const { status, output } = await check(options);
  assert.equal(status, 0, output);
  assert.match(output, pattern);
};
const fails = async (options, pattern) => {
  const { status, output } = await check(options);
  assert.equal(status, 1, output);
  assert.match(output, pattern);
};
const EXCEPTION = { issue: "SFNS-1", missing: "no declaration" };

describe("function declarations", { concurrency: 4 }, () => {
test("a declaration that follows the rule passes and its tables are named", async () => {
  await passes({}, /ok samplefn \(samplefn\): items/);
});

const swallowed = (call) => `try { ${call} } catch {}`;
for (const [name, options, call] of [
  ["opens a socket", { before: 'import net from "node:net"; net.connect(5432, "127.0.0.1");' }, "net.connect"],
  ["opens a socket through a named import", { before: 'import { connect } from "node:net";', during: "connect(5432);" }, "net.connect"],
  ["calls fetch", { during: 'fetch("http://127.0.0.1/");' }, "fetch"],
  ["sends an HTTP request", { before: 'import http from "node:http";', during: 'http.get("http://127.0.0.1/");' }, "http.get"],
  ["listens on a port", { before: 'import http from "node:http";', during: "http.createServer().listen(0);" }, "net.Server.listen"],
  ["binds a UDP socket", { before: 'import dgram from "node:dgram";', during: 'new dgram.Socket("udp4").bind(0);' }, "dgram.Socket.bind"],
  ["looks up a name", { before: 'import { lookup } from "node:dns/promises";', during: 'lookup("localhost").catch(() => {});' }, "dns.lookup"],
  ["imports a database driver", { before: 'import "pg";' }, "database driver pg"],
  ["requires a database driver", { before: 'import { createRequire } from "node:module";', during: 'createRequire(import.meta.url)("node:sqlite");' }, "database driver node:sqlite"],
  ["starts a child process", { before: 'import { execFileSync } from "node:child_process";', during: 'execFileSync("true");' }, "child_process.execFileSync"],
  ["starts a worker", { before: 'import { Worker } from "node:worker_threads";', during: 'new Worker("", { eval: true });' }, "worker_threads.Worker"],
  ["swallows the blocked error", { during: swallowed('fetch("http://127.0.0.1/");') }, "fetch"],
  ["swallows a failed driver import", { before: 'await import("postgres").catch(() => {});' }, "database driver postgres"],
  ["calls fetch after it returned", { during: `setTimeout(() => { ${swallowed('fetch("http://127.0.0.1/");')} }, 20);` }, "fetch"],
]) {
  test(`a package that ${name} fails`, async () => {
    await fails({ code: source(options) }, new RegExp(`FAIL samplefn \\(samplefn\\): it called ${call.replaceAll(".", "\\.")} while it was described`));
  });
}

test("the environment is empty", async () => {
  await passes({ code: source({ before: 'if (process.env.PATH || process.env.HOME) throw new Error("not empty");' }) }, /ok samplefn/);
});

test("a declaration that never returns fails at the time limit", async () => {
  await fails({ code: source({ during: "for (;;);" }), args: ["--timeout=1500"] }, /it did not answer within 1500 ms/);
  await fails({ code: source({ during: "setInterval(() => {}, 1000);" }), args: ["--timeout=1500"] }, /it kept the process running within 1500 ms/);
});

test("a declaration that fails after it was returned fails", async () => {
  await fails({ code: source({ during: '(async () => { throw new Error("DATABASE_URL is required"); })();' }) },
    /the process failed after the declaration was built: Error: DATABASE_URL is required/);
  await fails({ code: source({ during: 'setTimeout(() => { throw new Error("late"); }, 20);' }) }, /was built: Error: late/);
});

test("a package that ends the process fails", async () => {
  await fails({ code: source({ before: "process.exit(0);" }) }, /the process ended without an answer/);
});

test("the mark migrations: \"own\" needs no getSchema() and no package.json field", async () => {
  const own = MARK.replace(" }", ', migrations: "own" }');
  await passes({ code: source({ mark: own, schema: "" }), manifest: { superfunctions: undefined } }, /own migrations/);
});

test("a declaration without the symbol, the schema, the field or createServer() fails", async () => {
  await fails({ code: source({ mark: "undefined" }) }, /carries no superfunctions\.app symbol/);
  await fails({ code: source({ mark: MARK.replace('packageName: "samplefn"', 'packageName: "oldfn"') }) }, /packageName "oldfn" is not a package of samplefn/);
  await fails({ code: source({ mark: MARK.replace('packageName: "samplefn"', 'packageName: ""') }) }, /packageName "" is not a package/);
  await fails({ code: source({ schema: "" }) }, /has no getSchema\(\)/);
  await fails({ code: source({ schema: "getSchema: () => [],"}) }, /does not return \{ version, schemas \}/);
  await fails({ manifest: { superfunctions: undefined } }, /no superfunctions\.initFunction/);
  await fails({ code: "export const samplefn = () => ({});" }, /has no createServer\(\)/);
});

test("a server without tables needs only createServer(), and may not hide a schema", async () => {
  const entry = { declaration: { module: "samplefn", export: "samplefn", tables: false } };
  await passes({ entry, code: "export const samplefn = () => ({ createServer() {} });" }, /no tables/);
  await fails({ entry }, /but the declaration describes tables/);
});

test("a helper's getSchema() is loaded and checked", async () => {
  const entry = { declaration: undefined, schema: { module: "samplefn", export: "getSchema" } };
  const manifest = { superfunctions: undefined };
  await passes({ entry, manifest, code: `export const getSchema = () => (${SCHEMA});` }, /items/);
  await fails({ entry, manifest }, /exports no function getSchema/);
});

test("a function folder without an entry, and an entry without a folder, fail", async () => {
  await fails({ folders: { newfn: "public" } }, /FAIL newfn: no entry/);
  await fails({ list: { functions: { samplefn: { outside: "no server" }, gonefn: { outside: "no server" } } } }, /FAIL gonefn: .*no such function folder/);
  await fails({ entry: { outside: "no server" } }, /exactly one of declaration, schema or outside/);
});

test("the docs folder is no function, and a new function folder beside it still needs an entry", async () => {
  await passes({ folders: { docs: "public" } }, /0 problem/);
  const { status, output } = await check({ folders: { docs: "public", newfn: "public" } });
  assert.equal(status, 1, output);
  assert.deepEqual(output.match(/FAIL .*/g), [
    "FAIL newfn: no entry in function-declarations.json; a new function follows the rule and gets no exception",
  ]);
});

test("an exception names its issue and what is missing, and ends when the function complies", async () => {
  const code = "export const other = () => ({});";
  const manifest = { superfunctions: undefined };
  await passes({ code, manifest, entry: { exception: EXCEPTION } }, /exception samplefn \(samplefn\), SFNS-1: samplefn exports no function samplefn/);
  await fails({ code, manifest, entry: { exception: { missing: "no declaration" } } }, /the exception names no issue/);
  await fails({ code, manifest, entry: { exception: { issue: "SFNS-1" } } }, /does not say what is missing/);
  await fails({ entry: { exception: EXCEPTION } }, /follows the rule now, so remove its exception/);
});

test("an exception that the base does not have fails", async () => {
  const code = "export const other = () => ({});";
  const manifest = { superfunctions: { initFunction: "gone" } };
  const INIT = { ...EXCEPTION, names: "gone" };
  const now = { code, manifest, entry: { exception: EXCEPTION }, list: { initFunctions: { samplefn: INIT } } };
  const had = { functions: { samplefn: { exception: EXCEPTION } }, initFunctions: { samplefn: INIT } };
  await passes({ ...now, base: had }, /0 problem/);
  await fails({ ...now, base: { ...had, initFunctions: { samplefn: { ...INIT, names: "other" } } } }, /FAIL samplefn: a new exception/);
  await fails({ ...now, base: { functions: {}, initFunctions: {} } }, /FAIL samplefn: a new exception[\s\S]*2 problem|2 problem[\s\S]*a new exception/);
});

test("an exception may name a package that its issue adds", async () => {
  const entry = { declaration: { module: "@samplefn/node", export: "samplefn" } };
  await passes({ entry: { ...entry, exception: EXCEPTION } }, /0 problem/);
  await fails({ entry }, /no package in this repository has that name/);
});

test("a missing build output fails with that reason, for an exception too", async () => {
  await fails({ code: "" }, /samplefn \(samplefn\): not built: samplefn\/core\/dist\/index\.js is missing/);
  await fails({ code: "", entry: { exception: EXCEPTION } }, /samplefn \(samplefn\): not built/);
});

test("superfunctions.initFunction must name an exported function, or be an exception", async () => {
  const manifest = { superfunctions: { initFunction: "gone" } };
  const list = { initFunctions: { samplefn: { ...EXCEPTION, names: "gone" } } };
  await fails({ manifest }, /samplefn: superfunctions\.initFunction: samplefn exports no function gone/);
  await passes({ manifest, list }, /0 problem/);
  const code = source({ before: 'await import("pg").catch(() => {});' });
  await fails({ code, entry: { declaration: undefined, outside: "no server" } }, /initFunction: it called database driver pg/);
  await fails({ manifest: { superfunctions: { initFunction: "alsoGone" } }, list }, /its exception is for gone, but .* names alsoGone/);
  await fails({ manifest, list, code: 'throw new Error("broken");', entry: { declaration: undefined, outside: "no server" } }, /initFunction: broken/);
  const cli = { exports: undefined, ...manifest };
  const outside = { declaration: undefined, outside: "no server" };
  for (const exports of [undefined, { "./config": "./dist/index.js" }]) await passes({ manifest: { ...cli, exports }, list, entry: outside }, /0 problem/);
  await fails({ manifest: { ...cli, exports: { ".": "./dist/gone.js" } }, list, entry: outside }, /not built/);
  await fails({ manifest: { ...cli, exports: { default: "./dist/gone.js" } }, list, entry: outside }, /not built/);
  await fails({ manifest: cli, entry: outside }, /initFunction: the package has no module to import/);
  await fails({ list: { initFunctions: { samplefn: { ...EXCEPTION, names: "samplefn" } } } }, /samplefn exists now, so remove its exception/);
  await fails({ manifest: { superfunctions: undefined }, list }, /has no superfunctions\.initFunction now/);
});

const plugin = (name) => ({
  [`samplefn/${name}/package.json`]: { name: `@samplefn/${name}`, type: "module", exports: "./dist/index.js" },
  [`samplefn/${name}/dist/index.js`]: `export const plugin = (prefix) => ({ table: prefix + "${name}" });`,
});
const withPlugins = {
  code: `export const samplefn = ({ plugins }) => ({ createServer() {}, [${SYMBOL}]: ${MARK}, getSchema: () => ({
    version: 1, schemas: plugins.map(({ table }) => ({ modelName: table, fields: { id: {} } })) }) });`,
  entry: { declaration: { module: "samplefn", export: "samplefn", config: { plugins: [
    { $call: "@samplefn/one#plugin", args: ["t_"] }, { $call: "@samplefn/two#plugin", args: ["t_"] },
  ] } } },
  files: { ...plugin("one"), ...plugin("two") },
};

test("plugins in the sample config are built from their own packages", async () => {
  await passes(withPlugins, /ok samplefn \(samplefn\): t_one, t_two/);
});

test("a call inside another call's arguments is built, and a sample that needs an unbuilt package is left out", async () => {
  const call = (name, args) => ({ $call: `@samplefn/${name}#plugin`, args });
  const nested = { "samplefn/two/dist/index.js": "export const plugin = (inner) => ({ table: `two_${inner.table}` });" };
  const files = { ...withPlugins.files, ...nested };
  const entryOf = (config) => ({ declaration: { module: "samplefn", export: "samplefn", config } });
  const inList = { ...withPlugins, files, entry: entryOf({ plugins: [call("two", [call("one", ["t_"])]), call("one", ["t_"])] }) };
  await passes(inList, /: two_t_one, t_one\n/);
  await passes({ ...inList, args: ["--filter=./samplefn/core", "--filter=./samplefn/one"] }, /: t_one\n/);
  const property = { ...withPlugins, files, entry: entryOf({ plugins: [], store: call("one", ["t_"]) }) };
  await passes({ ...property, args: ["--filter=./samplefn/core"] }, /did not build it: samplefn/);
  const stores = { ...withPlugins, files, entry: entryOf({ plugins: [], stores: [call("one", ["t_"])] }) };
  await passes({ ...stores, args: ["--filter=./samplefn/core"] }, /did not build it: samplefn/);
  const argument = { ...withPlugins, files, entry: entryOf({ plugins: [], store: call("two", [call("one", ["t_"])]) }) };
  await passes({ ...argument, args: ["--filter=./samplefn/core", "--filter=./samplefn/two"] }, /did not build it: samplefn/);
});

test("a plugin whose package does not exist fails, with filters too", async () => {
  const entry = { declaration: { module: "samplefn", export: "samplefn", config: { plugins: [{ $call: "@samplefn/typo#plugin" }] } } };
  for (const args of [[], ["--filter=./samplefn/core"]]) await fails({ entry, args }, /no package in this repository provides @samplefn\/typo#plugin/);
});

test("filters load only what the job built, and name the rest", async () => {
  await passes({ ...withPlugins, args: ["--filter=..../samplefn/core", "--filter=..../samplefn/one", "--filter=./samplefn/two"] }, /: t_one, t_two/);
  await passes({ ...withPlugins, args: ["--filter=..../samplefn/one"] }, /: t_one\n/);
  await passes({ code: "", args: ["--filter=./packages/db"] }, /not loaded, because this job did not build it: samplefn/);
});
});
