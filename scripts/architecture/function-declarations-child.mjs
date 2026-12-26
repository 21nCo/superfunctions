// The child process of function-declarations.mjs: closes off the network, database drivers and child processes, then
// loads one export of a built package and builds its declaration. The request is the JSON argument; every blocked call
// and the answer go to file descriptor 3, one JSON line each, so a package that catches the error cannot hide the call.
import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { writeSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import workerThreads from "node:worker_threads";

const DRIVERS = [
  "pg", "pg-native", "pg-pool", "postgres", "@neondatabase/serverless", "@vercel/postgres", "@electric-sql/pglite",
  "mysql", "mysql2", "mariadb", "@planetscale/database", "better-sqlite3", "sqlite3", "node:sqlite", "bun:sqlite",
  "sql.js", "@libsql/client", "libsql", "mssql", "tedious", "oracledb", "mongodb", "redis", "ioredis", "@redis/client",
  "@upstash/redis", "@prisma/client",
];

const request = JSON.parse(process.argv[2]);
const report = (line) => writeSync(3, `${JSON.stringify(line)}\n`);

function refuse(call) {
  report({ blocked: call });
  throw new Error(`${call} is closed off while a function is described`);
}

function block(target, label, names) {
  for (const name of names) {
    // A plain function, so it can also stand in for a class (`new WebSocket()`).
    if (typeof target[name] === "function") target[name] = function blocked() { refuse(`${label}${name}`); };
  }
}

const dnsCalls = (target) => Object.getOwnPropertyNames(target).filter((name) => /^(?:lookup|resolve|reverse)/.test(name));

block(globalThis, "", ["fetch", "WebSocket", "EventSource"]);
block(net, "net.", ["connect", "createConnection"]);
block(net.Socket.prototype, "net.Socket.", ["connect"]);
block(net.Server.prototype, "net.Server.", ["listen"]);
block(tls, "tls.", ["connect"]);
block(http, "http.", ["request", "get"]);
block(https, "https.", ["request", "get"]);
block(http2, "http2.", ["connect"]);
block(dgram, "dgram.", ["createSocket"]);
block(dgram.Socket.prototype, "dgram.Socket.", ["bind", "connect", "send"]);
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  block(target, "dns.", dnsCalls(target));
}
block(childProcess, "child_process.", ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
block(childProcess.ChildProcess.prototype, "ChildProcess.", ["spawn"]);
// A worker would start without these blocks.
block(workerThreads, "worker_threads.", ["Worker"]);
syncBuiltinESMExports();

const driverOf = (text) => DRIVERS.find((name) => text === name || text.startsWith(`${name}/`));
const { getBuiltinModule } = process;
process.getBuiltinModule = (id) => (driverOf(id) ? refuse(`database driver ${driverOf(id)}`) : getBuiltinModule(id));

// Each package is looked up from its own folder, so it is the workspace package and not a published copy of it.
let importFrom;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (driverOf(specifier)) refuse(`database driver ${driverOf(specifier)}`);
    const own = context.parentURL === import.meta.url;
    const resolved = nextResolve(specifier, own ? { ...context, parentURL: importFrom } : context);
    const driver = driverOf(resolved.url.split("/node_modules/").at(-1));
    if (driver) refuse(`database driver ${driver}`);
    return resolved;
  },
});

async function load({ module, export: name, from }) {
  importFrom = from;
  const value = (await import(module))[name];
  if (typeof value !== "function") throw Object.assign(new Error(`${module} exports no function ${name}`), { missingExport: true });
  return value;
}

// `{ "$call": "<module>#<export>", "args": [...] }` in a sample config is the result of that call, such as a plugin.
async function build(value) {
  if (value === null || typeof value !== "object") return value;
  if (value.$call) return (await load(value.$call))(...await build(value.args ?? []));
  const built = Array.isArray(value) ? [] : {};
  // One at a time: `importFrom` belongs to the import that is running.
  for (const [key, item] of Object.entries(value)) built[key] = await build(item);
  return built;
}

function tablesOf(schema) {
  const valid = Number.isInteger(schema?.version) && Array.isArray(schema.schemas) && schema.schemas.length > 0
    && schema.schemas.every((table) => typeof table?.modelName === "string" && Object.keys(table.fields ?? {}).length > 0);
  if (!valid) throw new Error("getSchema() does not return { version, schemas } with a modelName and fields for each table");
  return schema.schemas.map((table) => table.modelName);
}

function describe(declaration) {
  if (typeof declaration?.createServer !== "function") throw new Error("the declaration has no createServer()");
  const mark = declaration[Symbol.for("superfunctions.app")];
  if (request.tables === false) {
    if (mark || declaration.getSchema) throw new Error("the list says \"tables\": false, but the declaration describes tables");
    return { note: "no tables" };
  }
  if (typeof mark?.libraryName !== "string" || typeof mark.packageName !== "string") {
    throw new Error("the declaration carries no superfunctions.app symbol with libraryName and packageName");
  }
  const { packageName } = mark;
  if (mark.migrations === "own") return { packageName, note: "own migrations" };
  if (typeof declaration.getSchema !== "function") throw new Error("the declaration has no getSchema()");
  if (!request.cliField) throw new Error("its package.json has no superfunctions.initFunction, so the CLI cannot find it");
  return { packageName, tables: tablesOf(declaration.getSchema()) };
}

try {
  const run = await load(request.target);
  let answer = {};
  if (request.kind === "schema") answer = { tables: tablesOf(run()) };
  if (request.kind === "declaration") answer = describe(run(await build(request.config ?? {})));
  report({ ok: true, ...answer });
} catch (error) {
  const message = String(error?.message ?? error).split("\n")[0];
  const missing = /Cannot find (?:module|package) '([^']+)'/.exec(message)?.[1];
  // A workspace package resolves to its real folder, so a missing file outside node_modules is a missing build output.
  const file = missing?.startsWith("file:") ? fileURLToPath(missing) : missing;
  const notBuilt = file?.startsWith(request.root) && !file.includes("/node_modules/");
  report({ ok: false, missingExport: error?.missingExport === true, message: notBuilt ? `not built: ${file.slice(request.root.length + 1)} is missing` : message });
}
