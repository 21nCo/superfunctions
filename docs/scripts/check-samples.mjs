import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import { fromMarkdown } from "mdast-util-from-markdown";
import ts from "typescript";
import { readPnpmLock } from "../../scripts/workspace-lock.mjs";
import { assertYamlFrontMatter } from "../../scripts/docs-site/front-matter.mjs";
import { readDocsContent } from "./content.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const defaultContent = join(repoRoot, "docs/content");

// Run directly with pnpm run check:samples. Turbo runs this checker through the docs test task.
// Put `skip-check: <reason>` after ts or tsx on a fence for a deliberately incomplete sample.
function* samplesIn(node) {
  if (node.type === "code" && (node.lang === "ts" || node.lang === "tsx")) yield node;
  for (const child of node.children ?? []) yield* samplesIn(child);
}

export async function readSamples(directory = defaultContent) {
  const pages = await readDocsContent(directory);
  return Object.keys(pages).sort().filter((path) => /\.mdx?$/.test(path)).flatMap((path) => {
    const source = pages[path];
    assertYamlFrontMatter(source, path);
    const { content } = matter(source);
    const prefixLines = source.slice(0, source.length - content.length).split("\n").length - 1;
    return Array.from(samplesIn(fromMarkdown(content)), (block, index) => ({
      file: join(directory, path),
      line: prefixLines + block.position.start.line,
      virtualFile: join(directory, `${path}.sample-${index + 1}.${block.lang}`),
      code: block.value,
      skip: /^skip-check\s*(?::\s*(.*))?$/.exec(block.meta ?? ""),
    }));
  });
}

function packageName(specifier) {
  return /^(@[^/]+\/[^/]+|[^/@.][^/]*)/.exec(specifier)?.[0];
}

export async function workspaceImports(samples) {
  const { importers } = readPnpmLock(repoRoot);
  const workspaceNames = new Map(await Promise.all(
    Object.keys(importers).filter((directory) => directory !== ".").map(async (directory) => {
      const manifest = JSON.parse(await readFile(join(repoRoot, directory, "package.json"), "utf8"));
      return [manifest.name, directory];
    }),
  ));
  const workspaces = new Map();
  for (const { code } of samples) {
    for (const { fileName } of ts.preProcessFile(code, true, true).importedFiles) {
      const name = packageName(fileName);
      if (workspaceNames.has(name)) workspaces.set(name, workspaceNames.get(name));
    }
  }
  return workspaces;
}

function buildWorkspaceImports(workspaces) {
  if (process.env.TURBO_HASH || workspaces.size === 0) return 0;

  const { status, error } = spawnSync(process.execPath, [
    "scripts/build-outside-turbo.mjs", "--concurrency=1",
    ...[...workspaces.keys()].sort().map((name) => `--filter=${name}`),
  ], { cwd: repoRoot, stdio: "inherit" });
  if (error) throw error;
  return status ?? 1;
}

// BillFn and FileFn recipes use page-specific stubs and browser or worker programs.
// The site compiles standalone TS and TSX fences as modules and checks side-effect imports.
function diagnosticsFor(samples, workspaces) {
  const files = new Map(samples.map((sample) => [sample.virtualFile, sample]));
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noUncheckedSideEffectImports: true,
    skipLibCheck: true,
    noEmit: true,
    types: ["node"],
  };
  const host = ts.createCompilerHost(options);
  host.getCurrentDirectory = () => repoRoot;
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => files.has(file) || fileExists(file);
  host.readFile = (file) => files.get(file)?.code ?? readFile(file);
  host.getSourceFile = (file, languageVersion, ...rest) => files.has(file)
    ? ts.createSourceFile(file, files.get(file).code, languageVersion)
    : getSourceFile(file, languageVersion, ...rest);

  const program = ts.createProgram([...files.keys()], options, host);
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    let message = `TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
    const sample = files.get(diagnostic.file?.fileName);
    if (!sample) return message;
    const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    if (process.env.TURBO_HASH && [2307, 2882, 7016].includes(diagnostic.code)) {
      const specifier = sample.code.slice(diagnostic.start, diagnostic.start + diagnostic.length).replace(/^['"]|['"]$/g, "");
      const name = packageName(specifier);
      if (workspaces.has(name)) {
        message += ` Check the export and ensure "${name}#build" is in docs/turbo.json tasks.test.dependsOn.`;
      }
    }
    return `${location(sample.file, sample.line + line + 1)} ${message}`;
  });
}

function location(file, line) {
  return `${relative(repoRoot, file)}:${line}`;
}

async function main(directory) {
  const samples = await readSamples(directory);
  const checked = [];
  let skipped = 0;
  let missingReasons = 0;
  for (const sample of samples) {
    if (!sample.skip) {
      checked.push(sample);
      continue;
    }
    const reason = sample.skip[1]?.trim();
    const where = location(sample.file, sample.line);
    if (reason) {
      console.log(`Skipped ${where} (${reason})`);
      skipped++;
    } else {
      console.error(`${where} skip-check requires a reason`);
      missingReasons++;
    }
  }

  const workspaces = await workspaceImports(checked);
  const buildStatus = buildWorkspaceImports(workspaces);
  if (buildStatus) return buildStatus;
  const diagnostics = checked.length ? diagnosticsFor(checked, workspaces) : [];
  for (const diagnostic of diagnostics) console.error(diagnostic);
  console.log(`TypeScript samples: ${checked.length} checked, ${skipped} skipped, ${diagnostics.length + missingReasons} errors`);
  return diagnostics.length || missingReasons ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv[2] === undefined ? defaultContent : resolve(process.argv[2]));
}
