import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { walkFiles } from "../ci-utils.mjs";

// The function server setup rule (AGENTS.md "Function server setup", details in function-server-setup.md): every
// function folder is in function-declarations.json, and every declaration there loads from the built package without a
// database, a network or secrets. Needs Node.js 22.15 or later.
//
//   node scripts/architecture/function-declarations.mjs [--root=<dir>] [--timeout=<ms>] [--base=<commit>]
//     [--filter=<turbo filter>]...
//
// Without a filter it loads everything in the list. With filters (the CI job's own build filters) it loads only what
// the job built, and names what it left out. With a base commit it refuses an exception that the list there does not have.

const NOT_FUNCTIONS = new Set(["docs", "packages", "scripts"]);
const ISSUE = /^[A-Z]+-\d+$/;
const CHILD = path.join(import.meta.dirname, "function-declarations-child.mjs");

const args = process.argv.slice(2);
const option = (name, fallback) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const root = realpathSync(option("root", path.join(import.meta.dirname, "../..")));
const timeout = Number(option("timeout", 20_000));
const filters = args.filter((arg) => arg.startsWith("--filter="));
const builtDirs = filters.length > 0 && new Set(filters.map((arg) => arg.replace(/^--filter=(?:\.\.\.)?\.\//, "")));

const readJson = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const LIST = "scripts/architecture/function-declarations.json";
const { functions, initFunctions } = readJson(LIST);
const problems = [];
const leftOut = [];
const passed = [];
const waiting = [];

const folders = Object.keys(readJson("superfunctions.owners.json").paths)
  .filter((folder) => !folder.startsWith(".") && !NOT_FUNCTIONS.has(folder));
const packages = new Map(walkFiles(root, "package.json")
  .filter((file) => folders.includes(file.split("/")[0]))
  .map((file) => ({ dir: path.posix.dirname(file), manifest: readJson(file) }))
  .map((entry) => [entry.manifest.name, entry]));

const packageOf = (specifier) => packages.get(/^(?:@[^/]+\/)?[^/#]+/.exec(specifier)[0]);
const isBuilt = (specifier) => !builtDirs || builtDirs.has(packageOf(specifier)?.dir);
const target = (specifier, name) => ({
  module: specifier,
  export: name,
  from: pathToFileURL(path.join(root, packageOf(specifier)?.dir ?? "", "package.json")).href,
});

// Loads one export in a process of its own. Returns { ok, message, tables, note, blocked }.
function load(request) {
  const child = spawnSync(process.execPath, [CHILD, JSON.stringify({ ...request, root })], {
    cwd: root, env: {}, timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const lines = (child.output?.[3] ?? "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const blocked = [...new Set(lines.filter((line) => line.blocked).map((line) => line.blocked))];
  const answer = lines.find((line) => "ok" in line);
  if (child.error?.code === "ETIMEDOUT") {
    const message = answer ? "it kept the process running" : "it did not answer";
    return { ok: false, blocked, message: `${message} within ${timeout} ms` };
  }
  const errors = (child.stderr ?? "").trim().split("\n");
  const error = errors.find((line) => /^\w*Error\b/.test(line)) ?? errors.at(-1);
  if (!answer) return { ok: false, blocked, message: `the process ended without an answer: ${error}` };
  // Work that the declaration left running can still fail after it was returned.
  if (child.status !== 0) return { ok: false, blocked, message: `the process failed after the declaration was built: ${error}` };
  return { ...answer, blocked };
}

const missingBuild = (result) => !result.ok && result.message.startsWith("not built");
const reasonOf = (result) => (result.blocked.length > 0
  ? `it called ${result.blocked.join(", ")} while it was described` : result.message);

// Every `$call` in a sample config, also inside the arguments of another one.
const callsIn = (value) => (value === null || typeof value !== "object" ? []
  : [value.$call, ...Object.values(value).flatMap(callsIn)].filter((call) => typeof call === "string"));

function mapItems(value, change) {
  if (Array.isArray(value)) return value.map(change);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, change(item, key)]));
}

// Leaves out the items of a `plugins` list that the job did not build. Anything else in a sample is needed.
const withoutUnbuilt = (value, key) => (value?.$call ? value : mapItems(
  key === "plugins" && Array.isArray(value) ? value.filter((item) => !item?.$call || callsIn(item).every(isBuilt)) : value, withoutUnbuilt));
const withTargets = (value, key) => (key === "$call" ? target(...value.split("#")) : mapItems(value, withTargets));

function checkException(label, { issue, missing } = {}) {
  if (!ISSUE.test(issue ?? "")) problems.push(`${label}: the exception names no issue`);
  if (!missing) problems.push(`${label}: the exception does not say what is missing`);
}

function checkFunction(folder, entry) {
  const kinds = ["declaration", "schema", "outside"].filter((kind) => entry[kind]);
  if (kinds.length !== 1) {
    problems.push(`${folder}: the entry needs exactly one of declaration, schema or outside`);
    return;
  }
  const [kind] = kinds;
  if (entry.exception) checkException(folder, entry.exception);
  if (kind === "outside") return;

  const { module: specifier, export: name, config, tables } = entry[kind];
  const label = `${folder} (${specifier})`;
  if (!packageOf(specifier)) {
    // An excepted function may name the package that its issue adds.
    if (!entry.exception) problems.push(`${label}: no package in this repository has that name`);
    return;
  }
  for (const call of callsIn(config)) {
    if (!packageOf(call)) problems.push(`${label}: no package in this repository provides ${call}`);
  }
  // A changed plugin loads with its function, which the job built as the plugin's dependency.
  const sample = withoutUnbuilt(config);
  if (![specifier, ...callsIn(config)].some(isBuilt) || !callsIn(sample).every(isBuilt)) {
    leftOut.push(folder);
    return;
  }
  const result = load({
    kind, tables, target: target(specifier, name), config: withTargets(sample),
    cliField: Boolean(packageOf(specifier).manifest.superfunctions?.initFunction),
  });
  // The CLI resolves the package that the symbol names.
  if (result.ok && result.packageName !== undefined && packages.get(result.packageName)?.dir.split("/")[0] !== folder) {
    Object.assign(result, { ok: false, message: `the symbol's packageName "${result.packageName}" is not a package of ${folder}` });
  }
  const complies = result.ok && result.blocked.length === 0;
  if (!entry.exception && complies) passed.push(`${label}: ${result.note ?? result.tables.join(", ")}`);
  if (!entry.exception && !complies) problems.push(`${label}: ${reasonOf(result)}`);
  if (entry.exception && complies) problems.push(`${label}: it follows the rule now, so remove its exception`);
  if (entry.exception && !complies) waiting.push(`${label}, ${entry.exception.issue}: ${reasonOf(result)}`);
  if (entry.exception && missingBuild(result)) problems.push(`${label}: ${result.message}`);
}

// False for a CLI, which has no module, or only subpaths in its `exports`.
const hasRootModule = ({ exports, main }) => (exports && typeof exports === "object"
  ? "." in exports || !Object.keys(exports).some((key) => key.startsWith(".")) : Boolean(exports ?? main));

// `superfunctions.initFunction` in a package.json must name a function that the package exports.
function checkInitFunction(name, { manifest }) {
  const initFunction = manifest.superfunctions?.initFunction;
  const exception = initFunctions[name];
  if (exception) checkException(name, exception);
  if (!initFunction) {
    if (exception) problems.push(`${name}: it has no superfunctions.initFunction now, so remove its exception`);
    return;
  }
  if (exception && exception.names !== initFunction) {
    problems.push(`${name}: its exception is for ${exception.names}, but superfunctions.initFunction names ${initFunction}`);
    return;
  }
  if (!isBuilt(name)) {
    leftOut.push(name);
    return;
  }
  const result = hasRootModule(manifest) ? load({ kind: "export", target: target(name, initFunction) })
    : { ok: false, missingExport: true, blocked: [], message: "the package has no module to import" };
  if (missingBuild(result)) problems.push(`${name}: ${result.message}`);
  else if (result.ok && exception) problems.push(`${name}: ${initFunction} exists now, so remove its exception`);
  else if (!(exception ? result.missingExport : result.ok && result.blocked.length === 0)) problems.push(`${name}: superfunctions.initFunction: ${reasonOf(result)}`);
}

// An exception may only leave the list. A base without the list is the change that adds it.
function checkNewExceptions(base) {
  const git = (...command) => execFileSync("git", command, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  git("rev-parse", "--verify", `${base}^{commit}`);
  if (!git("ls-tree", "--name-only", base, "--", LIST)) return;
  const before = JSON.parse(git("show", `${base}:${LIST}`));
  const added = [
    ...Object.keys(functions).filter((folder) => functions[folder].exception && !before.functions[folder]?.exception),
    ...Object.keys(initFunctions).filter((name) => before.initFunctions[name]?.names !== initFunctions[name].names),
  ];
  for (const name of added) problems.push(`${name}: a new exception; the function follows the rule from the start`);
}

if (option("base", "")) checkNewExceptions(option("base"));
for (const folder of folders) {
  if (functions[folder]) checkFunction(folder, functions[folder]);
  else problems.push(`${folder}: no entry in function-declarations.json; a new function follows the rule and gets no exception`);
}
for (const folder of Object.keys(functions)) {
  if (!folders.includes(folder)) problems.push(`${folder}: the list has an entry, but there is no such function folder`);
}
for (const [name, entry] of packages) checkInitFunction(name, entry);
for (const name of Object.keys(initFunctions)) {
  if (!packages.has(name)) problems.push(`${name}: the list has an initFunction exception, but there is no such package`);
}

for (const line of passed) console.log(`ok ${line}`);
for (const line of waiting) console.log(`exception ${line}`);
if (leftOut.length > 0) console.log(`not loaded, because this job did not build it: ${[...new Set(leftOut)].join(", ")}`);
for (const line of problems) console.error(`FAIL ${line}`);
console.log(`${passed.length} setup(s) loaded, ${problems.length} problem(s)`);
process.exitCode = problems.length > 0 ? 1 : 0;
