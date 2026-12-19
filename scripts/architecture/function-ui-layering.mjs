import { readFileSync } from "node:fs";
import path from "node:path";
import {
  importSpecifiers, isSourceFile, loadParsers, packageNameOf, trackedEntries,
} from "../verify-public-boundary.mjs";

// Function UI packages rule (scripts/architecture/function-ui-packages.md): a function's framework package
// (<fn>/svelte, <fn>/react, <fn>/solid) keeps UIfn out of its install graph unless the app opts in through ./ui.
const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "../.."));
const tracked = trackedEntries(root);
const files = [...tracked.keys()];
const issues = new Set();
const warnings = new Set();
const parsers = await loadParsers();

const frameworkPackage = /^(?!uifn\/)[a-z0-9-]+fn\/(?:svelte|react|solid)$/;
const testSource = /(?:^|\/)(?:__tests__|__fixtures__|__mocks__|tests?|type-tests?|e2e|fixtures|stories)\/|\.(?:test|spec|stories)\.[^.]+$/;
const isUifn = name => name === "@uifn" || name?.startsWith("@uifn/");
const colourLiteral = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|hwb)\(/;
const sizeLiteral = /(?<![\w#.-])-?\d*\.?\d+(?:px|rem|em)\b/;
const styleSource = /\.(?:svelte|css|tsx|jsx)$/;

const directories = files
  .filter(file => path.posix.basename(file) === "package.json" && frameworkPackage.test(path.posix.dirname(file)))
  .map(file => path.posix.dirname(file));

for (const dir of directories) {
  const manifest = JSON.parse(readFileSync(path.join(root, dir, "package.json"), "utf8"));
  const label = `${dir}/package.json`;
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (isUifn(name)) issues.add(`${label}: ${manifest.name} lists ${name} in dependencies; UIfn is an optional peer only`);
  }
  for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
    if (!isUifn(name)) continue;
    if (!manifest.peerDependenciesMeta?.[name]?.optional) {
      issues.add(`${label}: ${manifest.name} lists peer ${name} without peerDependenciesMeta optional`);
    }
    if (range === "*" || range === "" || range === "latest") {
      warnings.add(`${label}: peer ${name} has no explicit range (${JSON.stringify(range)})`);
    }
  }

  const prefix = `${dir}/`;
  let usesUifn = false;
  for (const file of files) {
    if (!file.startsWith(prefix) || !["100644", "100755"].includes(tracked.get(file))) continue;
    const relative = file.slice(prefix.length);
    if (!relative.startsWith("src/") || testSource.test(relative)) continue;
    const underUi = relative.startsWith("src/ui/");
    const text = readFileSync(path.join(root, file), "utf8");
    if (isSourceFile(file)) {
      let imports = [];
      try {
        imports = importSpecifiers(file, text, parsers, { includeTypeSyntax: true });
      } catch (error) {
        warnings.add(`${file}: parser could not inspect imports (${error.message})`);
      }
      for (const { specifier, line } of imports) {
        if (!isUifn(packageNameOf(specifier))) continue;
        usesUifn = true;
        if (!underUi) issues.add(`${file}:${line}: imports ${specifier} outside src/ui/`);
      }
    }
    if (underUi && styleSource.test(file)) {
      text.split("\n").forEach((content, index) => {
        const code = content.replace(/\/\*.*?\*\/|\/\/.*$/g, "");
        if (colourLiteral.test(code)) issues.add(`${file}:${index + 1}: raw colour literal in a screen; use a --uifn-* token`);
        else if (sizeLiteral.test(code) && /(?:^|[\s;{"'])(?:[a-z-]+\s*:|style=|class=)/.test(code)) {
          warnings.add(`${file}:${index + 1}: raw size literal in a screen; use a --uifn-* token where one exists`);
        }
      });
    }
  }
  if (usesUifn && !manifest.exports?.["./ui"]) {
    issues.add(`${label}: ${manifest.name} imports UIfn but has no ./ui export`);
  }
}

for (const message of issues) console.log(`FLAG ${message}`);
for (const message of warnings) console.log(`WARN ${message}`);
const status = issues.size ? "flag" : warnings.size ? "warn" : "pass";
console.log(`ARCHITECTURE_REPORT function-ui-layering ${status} (${directories.length} framework packages, ${issues.size} flags, ${warnings.size} warnings)`);
