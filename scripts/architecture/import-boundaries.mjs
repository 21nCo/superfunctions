import { readFileSync } from "node:fs";
import path from "node:path";
import {
  importSpecifiers, isSourceFile, loadParsers, packageNameOf,
  trackedEntries, workspaceDirectories, workspacePatterns,
} from "../verify-public-boundary.mjs";
import { exportEntries, matchExport, literalTargets } from "../package-exports.mjs";

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "../.."));
const readJson = file => JSON.parse(readFileSync(path.join(root, file), "utf8"));
const tracked = trackedEntries(root);
const files = [...tracked.keys()];
const workspaces = workspaceDirectories(workspacePatterns(readJson("package.json")), files);
const packages = new Map(workspaces.map(dir => [dir, readJson(`${dir}/package.json`)]));
const byName = new Map([...packages].map(([dir, manifest]) => [manifest.name, dir]));
const runtimeEdges = new Map(workspaces.map(dir => [dir, new Set()]));
const issues = new Set();
const warnings = new Set([
  "runtime condition selection, including default conditions, unsupported, not checked",
  "inline type import emit unsupported, not checked",
]);
const parsers = await loadParsers();
function owner(file) {
  for (let dir = path.posix.dirname(file); dir !== "." && dir !== "/"; dir = path.posix.dirname(dir)) {
    if (packages.has(dir)) return dir;
  }
}

function isDeclaredExport(exports, subpath) {
  return literalTargets(matchExport(exportEntries(exports), subpath)?.target).length > 0;
}

const coreSdkDenylist = [
  "@aws-sdk/", "@google-cloud/", "@azure/", "@octokit/", "better-sqlite3", "pg",
  "postgres", "wrangler", "stripe", "resend", "nodemailer", "meilisearch",
  "elasticsearch", "@elastic/", "@opensearch-project/",
];
const isCore = (dir, name) => path.posix.basename(dir) === "core" || name?.endsWith("/core");
const implementation = dir => /(?:^|\/)(?:adapters|platforms|providers|(?:adapter|provider|platform)-[^/]+|(?:cli|server|worker|browser|cloudflare))(?:\/|$)/.test(dir);

function checkDirection(from, target, name, source) {
  const label = packages.get(from).name;
  if (/^@(?:21n|nucleum|rhombus|devroll)\//.test(name) && name !== "@21n/fonts" && !target) {
    issues.add(`${source}: ${label} depends on product package ${name}`);
  }
  if (isCore(from, label) && ((target && implementation(target)) ||
      coreSdkDenylist.some(sdk => sdk.endsWith("/") ? name.startsWith(sdk) : name === sdk))) {
    issues.add(`${source}: core depends on implementation ${name}`);
  }
}

for (const [dir, manifest] of packages) {
  const dependencies = { ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies };
  for (const [name, version] of Object.entries(dependencies)) {
    const dependency = typeof version === "string" && version.startsWith("npm:") ? packageNameOf(version.slice(4).replace(/@[^@/]+$/, "")) : name;
    const target = byName.get(dependency);
    if (target && target !== dir) runtimeEdges.get(dir).add(target);
    checkDirection(dir, target, dependency ?? name, `${dir}/package.json`);
  }
}

const testSource = /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|type-tests?|e2e|fixtures)\/|\.(?:test|spec)\.[^.]+$/;
const testTool = /^(?:vitest|playwright|jest)\.(?:config|global-setup|setup)(?:\.[^/]+)?$/;
// The DOM workspace keeps its Playwright page harnesses in browser/.
const browserHarness = "uifn/dom/browser/";
const sourceEdges = new Map(workspaces.map(dir => [dir, new Set()]));
for (const file of files) {
  if (!isSourceFile(file) || !["100644", "100755"].includes(tracked.get(file))) continue;
  const from = owner(file);
  if (!from || testSource.test(path.posix.relative(from, file)) ||
      testTool.test(path.posix.basename(file)) || file.startsWith(browserHarness)) continue;
  let imports;
  try {
    imports = importSpecifiers(file, readFileSync(path.join(root, file), "utf8"), parsers, {
      includeTypeSyntax: true,
    });
  } catch (error) {
    warnings.add(`${file}: parser could not inspect imports (${error.message})`);
    continue;
  }
  for (const { specifier, line, typeSyntax } of imports) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    const name = relative ? null : packageNameOf(specifier);
    const destination = relative && path.posix.join(path.posix.dirname(file), specifier);
    const target = relative
      ? (packages.has(destination) ? destination : owner(destination))
      : byName.get(name);
    const source = `${file}:${line}`;
    if (typeSyntax === "inline") {
      const crossesBoundary = relative ? target && target !== from : name && target !== from;
      if (crossesBoundary) warnings.add(`${source}: inline type import emit unsupported, not checked (${specifier})`);
      continue;
    }
    if (typeSyntax !== "type" && name) checkDirection(from, target, name, source);
    if (!target || (target === from && relative)) continue;
    if (target !== from && typeSyntax !== "type") sourceEdges.get(from).add(target);
    const manifest = packages.get(target);
    const subpath = name === specifier ? "." : `.${specifier.slice(name?.length ?? 0)}`;
    if (relative || (manifest.exports != null && !isDeclaredExport(manifest.exports, subpath))) {
      issues.add(`${source}: ${specifier} bypasses ${manifest.name} public entry points`);
    } else if (manifest.exports == null && subpath !== ".") {
      warnings.add(`${source}: legacy package subpath unsupported, not checked (${specifier})`);
    }
    if (typeSyntax !== "type" && relative) checkDirection(from, target, manifest.name, source);
  }
}

function findCycles(graph, label) {
  const stack = [];
  const visited = new Set();
  const visiting = new Map();
  function visit(dir) {
    if (visiting.has(dir)) {
      const cycle = [...stack.slice(visiting.get(dir)), dir].map(item => packages.get(item).name);
      issues.add(`${label} dependency cycle: ${cycle.join(" -> ")}`);
      return;
    }
    if (visited.has(dir)) return;
    visiting.set(dir, stack.length);
    stack.push(dir);
    for (const target of graph.get(dir)) visit(target);
    stack.pop();
    visiting.delete(dir);
    visited.add(dir);
  }
  for (const dir of graph.keys()) visit(dir);
}

findCycles(sourceEdges, "Source");
findCycles(runtimeEdges, "Runtime");
for (const message of issues) console.log(`FLAG ${message}`);
for (const message of warnings) console.log(`WARN ${message}`);
const status = issues.size ? "flag" : warnings.size ? "warn" : "pass";
console.log(`ARCHITECTURE_REPORT import-boundaries ${status} (${packages.size} workspaces, ${issues.size} flags, ${warnings.size} warnings)`);
