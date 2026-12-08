import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

export async function verifyTreeShaking(project, icons, invoke) {
  const directory = join(project, "tree-shaking");
  mkdirSync(directory);
  const samples = [];
  for (const [ref, { body }] of Object.entries(icons)) {
    if (samples.some((sample) => body.includes(sample.path))) continue;
    const path = [...body.matchAll(/<path\b[^>]*\bd="([^"]+)"/g)].map((match) => match[1])
      .find((data) => samples.every((sample) => !sample.body.includes(data)));
    if (!path) continue;
    samples.push({ icon: `lucide:${ref}`, name: `Sample${samples.length}`, body, path });
    if (samples.length === 50) break;
  }
  assert.equal(samples.length, 50, "expected 50 icons with distinct path data");
  const config = join(directory, "iconfn.config.json");
  writeFileSync(config, JSON.stringify({
    icons: samples.map(({ icon, name }) => ({ icon, name })),
    targets: [{ framework: "react", outDir: "generated" }],
  }));
  invoke("generate", "--config", config);
  const result = await build({
    stdin: { contents: 'import { Sample0 } from "./generated/index.js"; export const Icon = Sample0;', resolveDir: directory },
    bundle: true, format: "esm", external: ["react"], minify: true, treeShaking: true, write: false,
  });
  const bundle = result.outputFiles[0].text;
  for (const { name, path } of samples) {
    assert.equal(bundle.includes(path), name === "Sample0", `unexpected path data result for ${name}`);
  }
  console.log("Tree-shaking check: the React bundle contains 1 of 50 generated icons.");
}
