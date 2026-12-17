import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { runCacFixture } from "./fixtures/cac/index.js";
import { runCommanderFixture } from "./fixtures/commander/index.js";
import { runParseArgsFixture } from "./fixtures/parse-args/index.js";

const coreDir = fileURLToPath(new URL("..", import.meta.url));
const repoDir = path.resolve(coreDir, "../..");
const docsDir = path.resolve(coreDir, "../docs/content/docs");
const mirrorPath = "reference/core-readme.md";
const run = promisify(execFile);
const tsc = createRequire(import.meta.url).resolve("typescript/lib/tsc.js");

async function readDocs(directory = docsDir): Promise<Array<{ file: string; source: string }>> {
  const pages = [];
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      pages.push(...await readDocs(filename));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      pages.push({
        file: path.relative(docsDir, filename).split(path.sep).join("/"),
        source: await fs.readFile(filename, "utf8"),
      });
    }
  }
  return pages;
}

function extractExamples(file: string, source: string) {
  const blocks = Array.from(source.matchAll(
    /^(<!-- requires-network -->\r?\n)?<!-- example -->\r?\n[ \t\r\n]*```(?:ts|typescript)\r?\n([\s\S]*?)^```[ \t]*\r?$/gm,
  ));
  const markers = Array.from(source.matchAll(/^<!-- example -->\r?$/gm));
  expect(blocks.length, `${file}: each example marker must introduce a TypeScript fence`).toBe(markers.length);

  return blocks.map(([, network, code], index) => {
    const line = source.slice(0, markers[index].index).split("\n").length;
    const name = file.replace(/\.md$/, "").replaceAll("/", "-");
    return { file, name: `${name}-L${line}`, code, network: network !== undefined };
  });
}

function docsRoute(file: string) {
  return "/docs" + (file === "index.md" ? "" : "/" + file.replace(/(?:\/index)?\.md$/, ""));
}

describe("published documentation", () => {
  let readme: string;
  let pages: Awaited<ReturnType<typeof readDocs>>;

  beforeAll(async () => {
    [readme, pages] = await Promise.all([
      fs.readFile(path.join(coreDir, "README.md"), "utf8"),
      readDocs(),
    ]);
  });

  it("type-checks the marked TypeScript examples against the built package and runs the offline ones", async () => {
    const examples = [
      ...extractExamples("README.md", readme),
      ...pages.filter(({ file }) => file !== mirrorPath).flatMap(({ file, source }) => extractExamples(file, source)),
    ];
    expect(examples).not.toHaveLength(0);
    expect(examples.some(({ network }) => !network)).toBe(true);

    // Under coreDir so Node and TypeScript resolve the package by its own public export map.
    const scratch = await fs.mkdtemp(path.join(coreDir, ".docs-examples-"));
    try {
      const files = await Promise.all(examples.map(async ({ name, code }) => {
        const file = path.join(scratch, `${name}.mts`);
        await fs.writeFile(file, code);
        return file;
      }));
      try {
        await run(process.execPath, [
          tsc, "--strict", "--skipLibCheck", "--target", "ES2022",
          "--module", "NodeNext", "--types", "node", "--pretty", "false",
          "--noEmitOnError", ...files,
        ], { cwd: coreDir, timeout: 25_000 });
      } catch (error) {
        const { stdout, stderr } = error as { stdout: string; stderr: string };
        throw new Error(`Documentation examples failed to compile\n${stdout}${stderr}`, { cause: error });
      }

      const offline = examples.filter(({ network }) => !network);
      for (const { file, name } of offline) {
        const { stdout, stderr } = await run(process.execPath, [path.join(scratch, `${name}.mjs`)], {
          cwd: scratch,
          timeout: 5_000,
        });
        if (file === "interaction-and-stdio.md") {
          expect(stdout).toBe('{"ok":true,"data":{"target":"local"}}\n');
          expect(stderr).toBe('{"level":"success","message":"selected local"}\n');
        }
      }
      console.log(`cliFn documentation: ${examples.length} examples type-checked, ${offline.length} run offline.`);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }, 45_000);

  it("keeps guide links, the README mirror and the export reference aligned with their sources", async () => {
    const routes = new Set(pages.map(({ file }) => docsRoute(file)));
    for (const { file, source } of [...pages, { file: "README.md", source: readme }]) {
      const route = docsRoute(file);
      const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
      const links = prose.matchAll(/\]\(([^\s)]+)\)/g);
      for (const [, href] of links) {
        expect(href, `${file}: guide links must work from their GitHub source`).not.toMatch(/^\/docs(?:\/|$)/);
        const repositoryLink = href.match(/^https:\/\/github\.com\/21nCo\/superfunctions\/(blob|tree)\/dev\/([^?#]+)/);
        if (repositoryLink) {
          const [, kind, target] = repositoryLink;
          const stat = await fs.stat(path.resolve(repoDir, decodeURIComponent(target)));
          expect(kind === "blob" ? stat.isFile() : stat.isDirectory(), `${file}: ${href} has no repository ${kind}`).toBe(true);
          continue;
        }
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) continue;
        const base = new URL(file.endsWith("index.md") ? `${route}/` : route, "https://clifn.com");
        const target = new URL(href, base).pathname.replace(/\/$/, "");
        expect(routes.has(target), `${file}: ${href} has no docs page`).toBe(true);
      }
    }

    const mirror = pages.find(({ file }) => file === mirrorPath)?.source;
    expect(mirror?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\r?\n/, "")).toBe(
      readme.replace(/^# cliFn\r?\n\r?\n/, ""),
    );

    const { exports } = JSON.parse(await fs.readFile(path.join(coreDir, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    const reference = pages.find(({ file }) => file === "reference/exports.md")?.source ?? "";
    const rows = Array.from(reference.matchAll(/^\| `(\.|\/[^ `]+)` \|/gm), ([, name]) => name);
    expect(rows.sort()).toEqual(Object.keys(exports).map((entry) => entry === "." ? entry : entry.slice(1)).sort());
  });

  it("keeps the runner usable with Commander, cac and parseArgs", async () => {
    await expect(runCommanderFixture(["--verbose", "greet", "--name", "Ada"])).resolves.toEqual({
      exitCode: 0,
      stdout: "[d] parser commander\n[i] hello Ada from commander\n",
      stderr: "",
    });

    await expect(runCacFixture(["greet", "--name", "Grace", "--json"])).resolves.toEqual({
      exitCode: 0,
      stdout: '{"ok":true,"parser":"cac","name":"Grace"}\n',
      stderr: "",
    });

    await expect(runParseArgsFixture(["greet", "--name", "Linus"])).resolves.toEqual({
      exitCode: 0,
      stdout: "[i] hello Linus from parseArgs\n",
      stderr: "",
    });
  });
});
