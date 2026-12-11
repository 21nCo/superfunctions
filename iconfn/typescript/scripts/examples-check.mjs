import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const svgFiles = { "LucideHouse.svg": "house", "LucideArrowRight.svg": "arrow-right" };
const svgNamespace = "http://www.w3.org/2000/svg";

function svgPaths(markup) {
  const { JSDOM } = require("jsdom");
  const { window } = new JSDOM(markup, { contentType: "image/svg+xml" });
  try {
    const root = window.document.documentElement;
    assert.equal(root.localName, "svg", "expected an SVG root element");
    assert.equal(root.namespaceURI, svgNamespace, "expected the SVG namespace");
    const paths = Array.from(root.getElementsByTagNameNS(svgNamespace, "path"), (path) => path.getAttribute("d")?.trim());
    assert.ok(paths.length > 0 && paths.every(Boolean), "expected nonempty SVG path data");
    return paths;
  } finally {
    window.close();
  }
}

export function verifySvgAssets(directory, icons) {
  for (const [file, name] of Object.entries(svgFiles)) {
    const expected = svgPaths(`<svg xmlns="${svgNamespace}">${icons[name].body}</svg>`);
    assert.deepEqual(svgPaths(readFileSync(join(directory, file), "utf8")), expected, file);
  }
}

export function verifyExamples(project, invokeFrom, icons) {
  const examples = join(project, "examples");
  cpSync(fileURLToPath(new URL("../examples", import.meta.url)), examples, { recursive: true });
  for (const framework of ["react", "svelte", "svg", "sprite"]) {
    const directory = join(examples, framework);
    invokeFrom(directory, "generate");
    invokeFrom(directory, "generate", "--check");
  }

  for (const name of ["react", "@types/react", "svelte"]) {
    const link = join(examples, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dirname(require.resolve(`${name}/package.json`)), link, "junction");
  }
  for (const framework of ["react", "svelte"]) {
    invokeFrom(join(examples, framework), "check", "--unused-fail");
  }
  const tsconfig = join(examples, "tsconfig.json");
  writeFileSync(tsconfig, JSON.stringify({
    compilerOptions: {
      strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", jsx: "react-jsx", skipLibCheck: true,
    },
    include: ["**/*.ts", "**/*.tsx", "**/*.svelte"],
  }));
  const checker = join(dirname(require.resolve("svelte-check/package.json")), "bin", "svelte-check");
  const diagnostics = execFileSync(process.execPath, [checker, "--workspace", examples, "--tsconfig", tsconfig], {
    cwd: examples, encoding: "utf8", timeout: 30_000,
  });
  assert.match(diagnostics, /found 0 errors and 0 warnings/);

  const { JSDOM } = require("jsdom");
  const svgExample = join(examples, "svg");
  const { window } = new JSDOM(readFileSync(join(svgExample, "example.html"), "utf8"));
  try {
    const sources = Array.from(window.document.querySelectorAll("img"), (image) => image.getAttribute("src"));
    assert.deepEqual(sources, Object.keys(svgFiles).map((file) => `./generated/${file}`));
  } finally {
    window.close();
  }
  verifySvgAssets(join(svgExample, "generated"), icons);
  console.log("Generated and checked the React, Svelte, SVG and sprite examples.");
}
