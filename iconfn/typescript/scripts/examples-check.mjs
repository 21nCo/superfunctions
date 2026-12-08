import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export function verifyExamples(project, invoke) {
  const examples = join(project, "examples");
  cpSync(fileURLToPath(new URL("../examples", import.meta.url)), examples, { recursive: true });
  for (const framework of ["react", "svelte", "svg", "sprite"]) {
    const config = join(examples, framework, "iconfn.config.json");
    invoke("generate", "--config", config);
    invoke("generate", "--check", "--config", config);
  }

  for (const name of ["react", "@types/react", "svelte"]) {
    const link = join(examples, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(dirname(require.resolve(`${name}/package.json`)), link, "junction");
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
    const images = Array.from(window.document.querySelectorAll("img"));
    assert.equal(images.length, 2);
    for (const image of images) {
      const svg = readFileSync(join(svgExample, image.getAttribute("src")), "utf8");
      const document = new JSDOM(svg, { contentType: "image/svg+xml" }).window;
      try {
        assert.ok(document.document.querySelector("svg path"), "expected an SVG with path data");
      } finally {
        document.close();
      }
    }
  } finally {
    window.close();
  }
  console.log("Generated and checked the React, Svelte, SVG and sprite examples.");
}
