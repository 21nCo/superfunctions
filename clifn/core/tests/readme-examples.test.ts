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
const docsDir = path.resolve(coreDir, "../docs/content/docs");
const mirrorPath = "reference/core-readme.md";
const run = promisify(execFile);
const tsc = createRequire(import.meta.url).resolve("typescript/lib/tsc.js");

async function readDocs() {
  const files = await fs.readdir(docsDir, { recursive: true });
  return Promise.all(files.filter((file) => file.endsWith(".md")).sort().map(async (file) => ({
    file: file.split(path.sep).join("/"),
    source: await fs.readFile(path.join(docsDir, file), "utf8"),
  })));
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
    return { name: `${name}-L${line}`, code, network: network !== undefined };
  });
}

function docsRoute(file: string) {
  return "/docs" + (file === "index.md" ? "" : "/" + file.replace(/(?:\/index)?\.md$/, ""));
}

describe("published documentation", () => {
  it("type-checks the marked TypeScript examples against the built package and runs the offline ones", async () => {
    const readme = await fs.readFile(path.join(coreDir, "README.md"), "utf8");
    const pages = (await readDocs()).filter(({ file }) => file !== mirrorPath);
    const examples = [
      ...extractExamples("README.md", readme),
      ...pages.flatMap(({ file, source }) => extractExamples(file, source)),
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
      for (const { name } of offline) {
        await run(process.execPath, [path.join(scratch, `${name}.mjs`)], {
          cwd: scratch,
          timeout: 5_000,
        });
      }
      console.log(`cliFn documentation: ${examples.length} examples type-checked, ${offline.length} run offline.`);
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }, 45_000);

  it("keeps guide links, the README mirror and the export reference aligned with their sources", async () => {
    const pages = await readDocs();
    const routes = new Set(pages.map(({ file }) => docsRoute(file)));
    for (const { file, source } of pages) {
      const route = docsRoute(file);
      const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, "");
      const links = prose.matchAll(/\]\(([^\s)]+)\)/g);
      for (const [, href] of links) {
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) continue;
        const base = new URL(file.endsWith("index.md") ? `${route}/` : route, "https://clifn.com");
        const target = new URL(href, base).pathname.replace(/\/$/, "");
        expect(routes.has(target), `${file}: ${href} has no docs page`).toBe(true);
      }
    }

    const readme = await fs.readFile(path.join(coreDir, "README.md"), "utf8");
    const mirror = pages.find(({ file }) => file === mirrorPath)?.source;
    expect(mirror?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n\r?\n/, "")).toBe(
      readme.replace(/^# cliFn\r?\n\r?\n/, "").replaceAll("](https://clifn.com/docs/", "](/docs/"),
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
