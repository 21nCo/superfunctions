#!/usr/bin/env node
// Builds the uifn size fixtures with Vite in production mode and checks their gzip budgets and code markers.
// Budgets live in uifn/examples/size-fixtures/budgets.json.
//
//   node scripts/verify-uifn-bundle-size.mjs                  check every fixture against its budget
//   node scripts/verify-uifn-bundle-size.mjs --budgets <file> check against another budgets file
//   node scripts/verify-uifn-bundle-size.mjs --record         rewrite budgets as measured size + headroom
//   node scripts/verify-uifn-bundle-size.mjs --json           print the machine-readable report
//
// The adapters and their @uifn dependencies must be built first (their dist output is what an app consumes).

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_ROOT = path.join(repoRoot, "uifn/examples/size-fixtures");
export const DEFAULT_BUDGETS_PATH = path.join(FIXTURE_ROOT, "budgets.json");
export const DEFAULT_HEADROOM = 0.1;

// Strings that survive minification and occur only in the named primitive's code (or the library it bundles).
export const UNRELATED_PRIMITIVE_MARKERS = Object.freeze({
  "qr-code": Object.freeze([
    "QRCode value and accessible label are required.", // @uifn/core QRCode contract
    "xMidYMid meet", // @uifn/core QRCode SVG parts
    "bad maskPattern:", // qrcode-generator
    "code length overflow", // qrcode-generator
  ]),
  "color-picker": Object.freeze([
    "--uifn-channel-position", // @uifn/core ColorPicker channel parts
    "area-thumb", // @uifn/core ColorPicker area part
  ]),
  // The @uifn/dom bindings other primitives wire. An adapter that installs every binding for every primitive
  // ships these in a Tabs-only app even though the QR-code and color-picker markers stay clean.
  dialog: Object.freeze([
    "create overlay DOM binding", // @uifn/dom overlay binding (Dialog, AlertDialog, Drawer, Popover, Tooltip, ...)
    "Overlay DOM binding requires a content element.",
  ]),
  select: Object.freeze([
    "create popup DOM binding", // @uifn/dom popup binding (Select, Combobox, Autocomplete, DatePicker, ColorPicker)
    "Popup DOM binding requires content and floating elements.",
  ]),
  slider: Object.freeze([
    "create gesture binding", // @uifn/dom gesture binding every range-gesture driver uses (Slider, Splitter, ...)
    "gesture-pointerdown",
  ]),
  menu: Object.freeze([
    "create menu DOM binding", // @uifn/dom menu binding (Menu, ContextMenu)
    "Menu DOM binding requires a content element.",
  ]),
  // Primitive names and part names from the definitions that carry their own roving-focus, gesture or popup
  // descriptors. An adapter that looks those up by primitive name ships every one of them in a one-primitive app.
  tabs: Object.freeze(['"Tabs"']),
  "pin-input": Object.freeze(['"PinInput"']),
  editable: Object.freeze(['"Editable"']),
  pagination: Object.freeze(['"Pagination"', '"pageTrigger"']),
  "tree-view": Object.freeze(['"TreeView"']),
  "segment-group": Object.freeze(['"SegmentGroup"']),
  "image-cropper": Object.freeze(['"ImageCropper"', '"cropArea"']),
  splitter: Object.freeze(['"Splitter"', '"resizeHandle"']),
  "date-picker": Object.freeze(['"DatePicker"']),
  // An adapter substrate that special-cases Menubar or AngleSlider by name ships that handling with every primitive.
  menubar: Object.freeze(['"Menubar"']),
  "angle-slider": Object.freeze(['"AngleSlider"']),
});

// Each adapter's fixtures build with the Vite and framework plugin its Workbench declares. The framework runtime
// is external: every app pays it once whatever it imports, so the budget tracks the uifn code a primitive adds.
export const FRAMEWORKS = Object.freeze({
  react: {
    workspace: "uifn/examples/react-workbench",
    plugin: { specifier: "@vitejs/plugin-react", options: {} },
    entryExtension: ".tsx",
    external: /^(?:react|react-dom)(?:\/|$)/,
  },
  svelte: {
    workspace: "uifn/examples/svelte-workbench",
    plugin: { specifier: "@uifn/vite-plugin-svelte", exportName: "svelte", options: {} },
    entryExtension: ".ts",
    external: /^svelte(?:\/|$)/,
  },
  solid: {
    workspace: "uifn/examples/solid-workbench",
    plugin: { specifier: "vite-plugin-solid", options: {} },
    entryExtension: ".tsx",
    external: /^solid-js(?:\/|$)/,
  },
});

export const PRIMITIVES = Object.freeze(["tabs", "menu"]);
export const STATIC_SVELTE_PARTS = Object.freeze(["button", "input", "textarea", "badge", "label"]);
const staticFixtures = new Set(STATIC_SVELTE_PARTS.map((part) => `svelte/${part}`));
const STATIC_HEADROOM = 0.05;
const CORE_FIXTURE = "core/multi-primitive";
const CORE_ERROR_TABLE_MARKER = "An overlay requiring an accessible name has none.";

/** Every adapter and core fixture with its entry file. */
export function listFixtures(root = FIXTURE_ROOT) {
  const fixtures = [];
  for (const framework of Object.keys(FRAMEWORKS)) {
    const files = new Set(readdirSync(path.join(root, framework)));
    const primitives = framework === "svelte" ? [...PRIMITIVES, ...STATIC_SVELTE_PARTS] : PRIMITIVES;
    for (const primitive of primitives) {
      const entry = `${primitive}${FRAMEWORKS[framework].entryExtension}`;
      if (!files.has(entry)) throw new Error(`size fixture ${framework}/${primitive} is missing ${path.join(root, framework, entry)}`);
      fixtures.push({ id: `${framework}/${primitive}`, framework, primitive, entry: path.join(root, framework, entry) });
    }
  }
  const coreEntry = path.join(root, `${CORE_FIXTURE}.ts`);
  if (!existsSync(coreEntry)) throw new Error(`size fixture ${CORE_FIXTURE} is missing ${coreEntry}`);
  return [...fixtures, { id: CORE_FIXTURE, entry: coreEntry }];
}

/** Marker hits per unrelated primitive; a fixture's own primitive is never unrelated. */
export function findUnrelatedPrimitiveCode(source, ownPrimitive, markers = UNRELATED_PRIMITIVE_MARKERS) {
  const hits = [];
  for (const [primitive, needles] of Object.entries(markers)) {
    if (primitive === ownPrimitive) continue;
    const found = needles.filter((needle) => source.includes(needle));
    if (found.length) hits.push({ primitive, markers: found });
  }
  return hits;
}

export function gzipBytes(source) {
  return gzipSync(Buffer.from(source, "utf8"), { level: 9 }).length;
}

export function budgetFor(measuredGzipBytes, headroom = DEFAULT_HEADROOM) {
  return Math.ceil(measuredGzipBytes * (1 + headroom));
}

/** Validates the budgets document; returns `{ budgets, errors }` with budgets keyed by fixture id. */
export function parseBudgets(document, fixtureIds) {
  const errors = [];
  const budgets = new Map();
  if (document?.schemaVersion !== 1 || typeof document.fixtures !== "object" || document.fixtures === null) {
    return { budgets, errors: ["budgets file must have schemaVersion 1 and a fixtures object"] };
  }
  for (const id of fixtureIds) {
    const entry = document.fixtures[id];
    if (!Number.isInteger(entry?.budgetGzipBytes) || entry.budgetGzipBytes <= 0) {
      errors.push(`${id}: budgetGzipBytes must be a positive integer`);
      continue;
    }
    budgets.set(id, entry.budgetGzipBytes);
  }
  for (const id of Object.keys(document.fixtures)) {
    if (!fixtureIds.includes(id)) errors.push(`${id}: budget has no fixture`);
  }
  return { budgets, errors };
}

// The published DOM package combines focus, layers, modal and popup code in one dist entry.
// Also recognize workspace sources, symlinks and the two external focus and positioning libraries.
const DOM_MODULE = /(?:^|\/)(?:@?uifn\/dom|tabbable|@floating-ui\/[^/]+)(?:\/|$)/;

/** Failures for one measured fixture: over budget, unrelated markers or retained DOM modules. */
export function evaluateFixture({ id, primitive, gzipBytes: measured, source, budget, modules }) {
  const failures = [];
  if (budget === undefined) failures.push({ code: "UIFN_BUNDLE_BUDGET_MISSING", fixture: id, gzipBytes: measured });
  else if (measured > budget) failures.push({ code: "UIFN_BUNDLE_BUDGET_EXCEEDED", fixture: id, gzipBytes: measured, budgetGzipBytes: budget });
  if (staticFixtures.has(id)) {
    if (!modules?.length) failures.push({ code: "UIFN_BUNDLE_MODULES_MISSING", fixture: id, message: `${id} has no rendered module data` });
    for (const module of modules ?? []) {
      if (DOM_MODULE.test(module.id.replaceAll("\\", "/").split(/[?#]/)[0])) {
        failures.push({ code: "UIFN_BUNDLE_STATIC_DOM", fixture: id, ...module });
      }
    }
  }
  if (id === CORE_FIXTURE) {
    const count = source.split(CORE_ERROR_TABLE_MARKER).length - 1;
    if (count !== 1) failures.push({ code: "UIFN_BUNDLE_CORE_RUNTIME_COUNT", fixture: id, count });
  } else {
    for (const hit of findUnrelatedPrimitiveCode(source, primitive)) {
      failures.push({ code: "UIFN_BUNDLE_UNRELATED_PRIMITIVE", fixture: id, primitive: hit.primitive, markers: hit.markers });
    }
  }
  return failures;
}

/** The ESM entry of `specifier` as the workspace at `workspace` resolves it (node_modules lookup upward). */
export function resolveModuleFrom(workspace, specifier) {
  for (let directory = path.join(repoRoot, workspace); ; directory = path.dirname(directory)) {
    const packageRoot = path.join(directory, "node_modules", specifier);
    if (existsSync(path.join(packageRoot, "package.json"))) {
      const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
      return path.join(packageRoot, esmEntry(manifest.exports?.["."] ?? manifest.exports) ?? manifest.module ?? manifest.main ?? "index.js");
    }
    if (directory === repoRoot || directory === path.dirname(directory)) break;
  }
  throw new Error(`${workspace} cannot resolve ${specifier}; run npm ci`);
}

function esmEntry(target) {
  if (typeof target === "string") return target;
  if (!target || typeof target !== "object") return undefined;
  for (const condition of ["import", "module", "default"]) {
    const entry = esmEntry(target[condition]);
    if (entry) return entry;
  }
  return undefined;
}

async function loadFrom(workspace, specifier) {
  return import(pathToFileURL(resolveModuleFrom(workspace, specifier)).href);
}

// Adapter CI builds the headless packages. Resolve the same styled subpaths from source when their
// packages haven't been built, as in the Svelte workbench. Keep the adapter itself on its dist path.
function styledAliases() {
  const aliases = [];
  if (!existsSync(path.join(repoRoot, "uifn/components-svelte/dist/index.js"))) {
    aliases.push({ find: /^@uifn\/components-svelte\/(.+)$/, replacement: path.join(repoRoot, "uifn/components-svelte/src/generated/$1/index.ts") });
  }
  if (!existsSync(path.join(repoRoot, "uifn/recipes/dist/component.mjs"))) {
    aliases.push({ find: /^@uifn\/recipes\/component$/, replacement: path.join(repoRoot, "uifn/recipes/src/component.ts") });
  }
  return aliases;
}

/** A tree-shaken module can still have a Rollup entry with no rendered code. */
export function renderedModules(chunks) {
  return chunks.flatMap((chunk) => Object.entries(chunk.modules)
    .filter(([, info]) => info.renderedLength > 0)
    .map(([id, info]) => ({ id, chunk: chunk.fileName, renderedLength: info.renderedLength })));
}

/** Builds one fixture with Vite in production mode; returns its emitted JavaScript (all chunks, in name order). */
export async function buildFixture(fixture) {
  const framework = FRAMEWORKS[fixture.framework];
  const vite = await loadFrom(framework?.workspace ?? FRAMEWORKS.svelte.workspace, "vite");
  const plugins = [];
  if (framework) {
    const pluginModule = await loadFrom(framework.workspace, framework.plugin.specifier);
    const createPlugin = framework.plugin.exportName ? pluginModule[framework.plugin.exportName] : pluginModule.default;
    plugins.push(createPlugin(framework.plugin.options));
  }
  const outDir = mkdtempSync(path.join(tmpdir(), "uifn-size-fixture-"));
  try {
    const result = await vite.build({
      configFile: false,
      root: path.dirname(fixture.entry),
      mode: "production",
      logLevel: "silent",
      plugins,
      resolve: staticFixtures.has(fixture.id) ? { alias: styledAliases() } : undefined,
      build: {
        outDir,
        emptyOutDir: true,
        write: false,
        modulePreload: false,
        reportCompressedSize: false,
        minify: "esbuild",
        target: "es2020",
        rollupOptions: {
          input: fixture.entry,
          external: framework && ((id) => framework.external.test(id)),
        },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]).flatMap((entry) => entry.output);
    const chunks = outputs
      .filter((output) => output.type === "chunk")
      .sort((left, right) => left.fileName.localeCompare(right.fileName));
    if (!chunks.length) throw new Error(`size fixture ${fixture.id} produced no JavaScript`);
    return {
      files: chunks.map((chunk) => chunk.fileName),
      source: chunks.map((chunk) => chunk.code).join("\n"),
      modules: renderedModules(chunks),
    };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

// Adapter sources import @uifn/core through the subpath that owns each binding, never the root barrel: a root
// import that keeps no binding (`import { type X }` under verbatimModuleSyntax) still loads every primitive.
export const ADAPTER_SOURCE_ROOTS = Object.freeze(["uifn/react/src", "uifn/solid/src", "uifn/svelte/lib"]);
const ADAPTER_SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".svelte"]);
const ROOT_BARREL = "@uifn/core";

function adapterSources(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return ["__tests__", "test", "node_modules"].includes(entry.name) ? [] : adapterSources(target);
    if (/\.test\.[^.]+$/.test(entry.name)) return [];
    return ADAPTER_SOURCE_EXTENSIONS.has(path.extname(entry.name)) ? [target] : [];
  });
}

/** The module specifier a node loads, for static and dynamic imports, re-exports, `import =` and import types. */
function loadedSpecifier(node) {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments[0];
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  return undefined;
}

/** 1-based lines, within `code`, of every specifier that loads the @uifn/core root barrel. */
function rootBarrelLines(code, fileName) {
  const source = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = [];
  const visit = (node) => {
    const specifier = loadedSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text === ROOT_BARREL) {
      lines.push(source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

function lineAt(text, offset) {
  return text.slice(0, offset).split("\n").length;
}

/** The literal text of a markup specifier node: a string, or a template literal without substitutions. */
function markupSpecifierText(node) {
  if (node?.type === "Literal") return node.value;
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return undefined;
}

/** Every ESTree node under `node` (the Svelte AST links children only through plain properties). */
function* svelteNodes(node, seen = new WeakSet()) {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (typeof node.type === "string") yield node;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "metadata") continue;
    for (const child of Array.isArray(value) ? value : [value]) yield* svelteNodes(child, seen);
  }
}

/**
 * Root-barrel lines of a Svelte component, parsed with the Svelte compiler: its `<script>` blocks go through the
 * TypeScript scan, and template expressions are checked for `import(...)`, so comments, text and styles that only
 * mention the barrel are never reported.
 */
function svelteRootBarrelLines(text, fileName) {
  // The Svelte 5 compiler @uifn/svelte builds with, not whichever copy the repository root happens to hoist.
  const { parse } = createRequire(path.join(repoRoot, "uifn/svelte/package.json"))("svelte/compiler");
  const ast = parse(text, { modern: true, filename: fileName });
  const lines = [];
  for (const script of [ast.module, ast.instance].filter(Boolean)) {
    const { start, end } = script.content;
    const offsetLine = lineAt(text, start) - 1;
    lines.push(...rootBarrelLines(text.slice(start, end), fileName).map((line) => line + offsetLine));
  }
  for (const node of svelteNodes(ast.fragment)) {
    const specifier = node.type === "ImportExpression" ? node.source : node.type === "TSImportType" ? node.argument?.literal ?? node.argument : undefined;
    if (markupSpecifierText(specifier) === ROOT_BARREL) lines.push(lineAt(text, specifier.start));
  }
  return lines;
}

/** `path:line` of every adapter import of the @uifn/core root barrel, however its statement is laid out. */
export function findRootBarrelImports(root = repoRoot, sourceRoots = ADAPTER_SOURCE_ROOTS) {
  const hits = [];
  for (const sourceRoot of sourceRoots) {
    for (const file of adapterSources(path.join(root, sourceRoot))) {
      const text = readFileSync(file, "utf8");
      const lines = file.endsWith(".svelte") ? svelteRootBarrelLines(text, file) : rootBarrelLines(text, file);
      for (const line of lines.sort((left, right) => left - right)) hits.push(`${path.relative(root, file)}:${line}`);
    }
  }
  return hits;
}

/** Measures every fixture and evaluates it against the budgets file. */
export async function verifyBundleSizes({ budgetsPath = DEFAULT_BUDGETS_PATH, fixtureRoot = FIXTURE_ROOT, only, build = buildFixture } = {}) {
  const known = listFixtures(fixtureRoot);
  const knownIds = known.map((fixture) => fixture.id);
  const fixtures = known.filter((fixture) => !only?.length || only.includes(fixture.id));
  const document = JSON.parse(readFileSync(budgetsPath, "utf8"));
  const { budgets, errors } = parseBudgets(document, knownIds);
  const failures = [
    ...(only ?? []).filter((id) => !knownIds.includes(id)).map((id) => ({
      code: "UIFN_BUNDLE_FIXTURE_UNKNOWN",
      message: `--fixture ${id} names no fixture; expected one of ${knownIds.join(", ")}`,
    })),
    // A check that measured nothing proves nothing, so it never passes.
    ...(fixtures.length === 0 ? [{ code: "UIFN_BUNDLE_NO_FIXTURES", message: "no fixture was selected for measurement" }] : []),
    ...errors.map((message) => ({ code: "UIFN_BUNDLE_BUDGETS_INVALID", message })),
    ...findRootBarrelImports().map((location) => ({ code: "UIFN_ADAPTER_ROOT_BARREL_IMPORT", location })),
  ];
  const measurements = [];
  for (const fixture of fixtures) {
    const { files, source, modules } = await build(fixture);
    const measured = gzipBytes(source);
    const budget = budgets.get(fixture.id);
    measurements.push({ fixture: fixture.id, files, rawBytes: Buffer.byteLength(source, "utf8"), gzipBytes: measured, budgetGzipBytes: budget ?? null });
    failures.push(...evaluateFixture({ id: fixture.id, primitive: fixture.primitive, gzipBytes: measured, source, budget, modules }));
  }
  return { ok: failures.length === 0, command: "verify-uifn-bundle-size", budgetsPath: path.relative(repoRoot, budgetsPath), measurements, failures };
}

/** The budgets document for a set of measurements: measured size plus headroom, rounded up. */
export function recordBudgets(measurements, headroom = DEFAULT_HEADROOM) {
  return {
    schemaVersion: 1,
    headroom,
    note: "budgetGzipBytes is the measured gzip size plus headroom. Raising a budget means editing this file in the pull request that needs it.",
    fixtures: Object.fromEntries(measurements.map(({ fixture, gzipBytes }) => {
      const override = staticFixtures.has(fixture) ? { headroom: STATIC_HEADROOM } : {};
      return [fixture, { ...override, measuredGzipBytes: gzipBytes, budgetGzipBytes: budgetFor(gzipBytes, override.headroom ?? headroom) }];
    })),
  };
}

function formatReport(report) {
  const lines = ["uifn bundle size (gzip, framework runtime excluded)"];
  for (const entry of report.measurements) {
    const budget = entry.budgetGzipBytes === null ? "no budget" : `budget ${entry.budgetGzipBytes} B`;
    lines.push(`  ${entry.fixture.padEnd(14)} ${String(entry.gzipBytes).padStart(7)} B gzip  ${String(entry.rawBytes).padStart(8)} B raw  ${budget}`);
  }
  for (const failure of report.failures) {
    if (failure.code === "UIFN_BUNDLE_BUDGET_EXCEEDED") lines.push(`  error: ${failure.fixture} is ${failure.gzipBytes} B gzip, over its ${failure.budgetGzipBytes} B budget`);
    else if (failure.code === "UIFN_BUNDLE_UNRELATED_PRIMITIVE") lines.push(`  error: ${failure.fixture} contains ${failure.primitive} code (${failure.markers.join(", ")})`);
    else if (failure.code === "UIFN_BUNDLE_CORE_RUNTIME_COUNT") lines.push(`  error: ${failure.fixture} contains ${failure.count} copies of the core error table (expected 1)`);
    else if (failure.code === "UIFN_BUNDLE_BUDGET_MISSING") lines.push(`  error: ${failure.fixture} has no budget`);
    else if (failure.code === "UIFN_BUNDLE_STATIC_DOM") lines.push(`  error: ${failure.fixture} retains ${failure.id} in ${failure.chunk}`);
    else if (failure.code === "UIFN_ADAPTER_ROOT_BARREL_IMPORT") lines.push(`  error: ${failure.location} imports the @uifn/core root barrel; import the subpath that owns the binding`);
    else lines.push(`  error: ${failure.message}`);
  }
  lines.push(report.ok ? "  ok: every fixture is within budget and free of unrelated primitives" : `  ${report.failures.length} failure(s)`);
  return lines.join("\n");
}

function optionValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === "" || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

export function parseArgs(argv) {
  const options = { budgetsPath: DEFAULT_BUDGETS_PATH, json: false, record: false, only: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--record") options.record = true;
    else if (arg === "--budgets") options.budgetsPath = path.resolve(optionValue(argv, ++index, arg));
    else if (arg === "--fixture") options.only.push(optionValue(argv, ++index, arg));
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.record) {
    const fixtures = listFixtures();
    if (fixtures.length === 0) throw new Error("no fixture to record a budget for");
    const measurements = [];
    for (const fixture of fixtures) {
      const { source, modules } = await buildFixture(fixture);
      const failures = evaluateFixture({ id: fixture.id, primitive: fixture.primitive, gzipBytes: gzipBytes(source), source, modules, budget: Number.POSITIVE_INFINITY });
      if (failures.length) {
        console.error(JSON.stringify({ ok: false, command: "verify-uifn-bundle-size --record", failures }, null, 2));
        process.exit(1);
      }
      measurements.push({ fixture: fixture.id, gzipBytes: gzipBytes(source) });
    }
    writeFileSync(options.budgetsPath, `${JSON.stringify(recordBudgets(measurements), null, 2)}\n`);
    console.log(`Recorded ${measurements.length} budgets in ${path.relative(repoRoot, options.budgetsPath)}`);
    return;
  }
  const report = await verifyBundleSizes({ budgetsPath: options.budgetsPath, only: options.only });
  console[report.ok ? "log" : "error"](options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  }
}
