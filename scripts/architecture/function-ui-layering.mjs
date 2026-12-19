import { readFileSync } from "node:fs";
import path from "node:path";
import {
  importSpecifiers, isSourceFile, loadParsers, packageNameOf, trackedEntries,
} from "../verify-public-boundary.mjs";

// Function UI packages rule (AGENTS.md "Function UI packages", details in scripts/architecture/function-ui-packages.md):
// a function's framework package (<fn>/svelte, <fn>/react, <fn>/solid) keeps UIfn out of its install graph and its
// root entry unless the app opts in through ./ui. Report-only while the check is tuned.
const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "../.."));
const tracked = trackedEntries(root);
const files = [...tracked.keys()];
const issues = new Set();
const warnings = new Set();
const parsers = await loadParsers();

const frameworkPackage = /^(?!uifn\/)[a-z0-9-]+fn\/(?:svelte|react|solid)$/;
const testSource = /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|type-tests?|e2e|fixtures|stories)\/|\.(?:test|spec|stories)\.[^.]+$/;
const toolConfig = /(?:^|\/)(?:vitest|vite|tsup|svelte|eslint|playwright|jest|rollup|tailwind|postcss|tsdown|unbuild)\.config\.[^/]+$/;
const isUifn = name => name === "@uifn" || name?.startsWith("@uifn/");
const aliasTarget = range => (typeof range === "string" && range.startsWith("npm:") ? packageNameOf(range.slice(4).replace(/@[^@/]+$/, "")) : null);
const styleSource = /\.(?:svelte|css|tsx|jsx)$/;

// Blank out comments and url(...) contents, keeping every newline so line numbers stay right.
const blankComments = text => text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, match => match.replace(/[^\n]/g, " "))
  .replace(/(^|[^:])\/\/.*$/gm, (match, lead) => lead + " ".repeat(match.length - lead.length));
const blank = text => blankComments(text).replace(/url\([^)]*\)/g, match => match.replace(/[^\n]/g, " "));
const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const hexColour = /(?<=[:(,\s]|:\s*["'`]|(?:fill|stroke|stop-color|flood-color)=["'])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![-\w])(?!\s*\{)/g;
const functionColour = /\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|hwb)\(/gi;
const namedColour = /(?:^|[\s;{"'])(?:color|background(?:-color)?|border(?:-[a-z]+)?-color|fill|stroke|outline-color)\s*:\s*["']?(?:white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|navy|teal)\b/gi;
const declaration = /([a-zA-Z-]+)\s*:\s*([^;{}]+)/g;
const sizeLiteral = /(?<![\w#.-])-?\d*\.?\d+(?:px|rem|em)\b/;

function hasTarget(entry) {
  if (typeof entry === "string") return entry.length > 0;
  if (Array.isArray(entry)) return entry.some(hasTarget);
  return entry !== null && typeof entry === "object" && Object.values(entry).some(hasTarget);
}

const directories = files
  .filter(file => path.posix.basename(file) === "package.json" && frameworkPackage.test(path.posix.dirname(file)))
  .map(file => path.posix.dirname(file));

for (const dir of directories) {
  const manifest = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8"));
  const label = `${dir}/package.json`;
  for (const field of ["dependencies", "optionalDependencies"]) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (isUifn(name) || isUifn(aliasTarget(range))) {
        issues.add(`${label}: ${manifest.name} lists ${isUifn(name) ? name : aliasTarget(range)} in ${field}; UIfn is an optional peer only`);
      }
    }
  }
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (!isUifn(name) && !isUifn(aliasTarget(range))) continue;
    if (!manifest.peerDependenciesMeta?.[name]?.optional) {
      issues.add(`${label}: ${manifest.name} lists peer ${name} without peerDependenciesMeta optional`);
    }
    const aliased = typeof range === "string" && range.startsWith("npm:") ? range.slice(4) : null;
    const version = aliased === null ? range : aliased.includes("@", 1) ? aliased.slice(aliased.lastIndexOf("@") + 1) : "";
    if (version === "*" || version === "" || version === "latest") {
      warnings.add(`${label}: peer ${name} has no explicit range (${JSON.stringify(range)})`);
    }
  }

  const prefix = `${dir}/`;
  const uiRoot = `${dir}/src/ui`;
  let usesUifn = false;
  const uifnImports = new Set();
  const aliases = new Map();
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]) {
    for (const [name, range] of Object.entries(manifest[field] ?? {})) {
      if (isUifn(aliasTarget(range))) aliases.set(name, aliasTarget(range));
    }
  }
  for (const file of files) {
    if (!file.startsWith(prefix) || !["100644", "100755"].includes(tracked.get(file))) continue;
    const relative = file.slice(prefix.length);
    const published = relative.startsWith("src/") || !relative.includes("/");
    if (!published || testSource.test(relative) || toolConfig.test(relative)) continue;
    const underUi = relative.startsWith("src/ui/");
    const text = readFileSync(path.join(root, file), "utf8");
    const specifiers = [];
    if (isSourceFile(file)) {
      try {
        specifiers.push(...importSpecifiers(file, text, parsers, { includeTypeSyntax: true }));
      } catch (error) {
        warnings.add(`${file}: parser could not inspect imports (${error.message})`);
      }
    }
    if (/\.(?:css|svelte)$/.test(file)) {
      const stripped = blankComments(text);
      // Only CSS counts: a whole stylesheet, or the <style> blocks of a Svelte file.
      const css = file.endsWith(".css")
        ? [[0, stripped]]
        : [...stripped.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(m => [m.index + m[0].indexOf(m[1]), m[1]]);
      for (const [offset, block] of css) {
        for (const match of block.matchAll(/@import\s*(?:url\(\s*)?["']?([^"')\s;]+)/gi)) {
          specifiers.push({ specifier: match[1], line: lineOf(stripped, offset + match.index) });
        }
      }
    }
    for (const { specifier, line } of specifiers) {
      const imported = aliases.get(packageNameOf(specifier)) ?? packageNameOf(specifier);
      if (isUifn(imported)) {
        usesUifn = true;
        uifnImports.add(aliases.has(packageNameOf(specifier)) ? packageNameOf(specifier) : imported);
        if (!underUi) issues.add(`${file}:${line}: imports ${specifier} outside src/ui/`);
      } else if (!underUi && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        const target = path.posix.join(path.posix.dirname(file), specifier);
        if (target === uiRoot || target.startsWith(`${uiRoot}/`)) {
          issues.add(`${file}:${line}: imports ${specifier} from src/ui/; only the ./ui entry may reach screens`);
        }
      }
    }
    if (underUi && styleSource.test(file)) {
      const code = blank(text);
      const coloured = new Set();
      for (const pattern of [hexColour, functionColour, namedColour]) {
        for (const match of code.matchAll(pattern)) coloured.add(lineOf(code, match.index));
      }
      for (const line of coloured) issues.add(`${file}:${line}: raw colour literal in a screen; use a --uifn-* token`);
      for (const match of code.matchAll(declaration)) {
        if (sizeLiteral.test(match[2])) {
          warnings.add(`${file}:${lineOf(code, match.index)}: raw size literal in a screen; use a --uifn-* token where one exists`);
        }
      }
    }
  }
  for (const name of uifnImports) {
    if (!manifest.peerDependencies?.[name] || !manifest.peerDependenciesMeta?.[name]?.optional) {
      issues.add(`${label}: ${manifest.name} imports ${name} but does not list it as an optional peer`);
    }
    if (!manifest.devDependencies?.[name]) {
      warnings.add(`${label}: ${manifest.name} imports ${name} but does not list it in devDependencies`);
    }
  }
  if (usesUifn && !hasTarget(manifest.exports?.["./ui"])) {
    issues.add(`${label}: ${manifest.name} imports UIfn but has no ./ui export that resolves to a file`);
  }
}

for (const message of issues) console.log(`FLAG ${message}`);
for (const message of warnings) console.log(`WARN ${message}`);
const status = issues.size ? "flag" : warnings.size ? "warn" : "pass";
console.log(`ARCHITECTURE_REPORT function-ui-layering ${status} (${directories.length} framework packages, ${issues.size} flags, ${warnings.size} warnings)`);
