import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

const temporary = mkdtempSync(join(tmpdir(), "feature-map-packed-"));
function npm(args, cwd = process.cwd()) {
  return execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

try {
  npm(["run", "build"]);
  const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", temporary, "--ignore-scripts"]));
  writeFileSync(join(temporary, "package.json"), JSON.stringify({ name: "test-feature-map-consumer", private: true, type: "module" }));
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", join(temporary, packed.filename)], temporary);
  const main = `
import { parseSubjectId, validateFeatureMap, featureMapSchemaV1 } from "@superfunctions/feature-map";
if (!parseSubjectId("files/upload#success") || validateFeatureMap(null).ok || featureMapSchemaV1.title !== "Feature map v1") {
  throw new Error("Feature map root export failed");
}
`;
  const node = `
import { loadFeatureMaps } from "@superfunctions/feature-map/node";
import schema from "@superfunctions/feature-map/schema/feature-map.v1.json" with { type: "json" };
if (!(await loadFeatureMaps(process.cwd())).ok || schema.$id !== "urn:superfunctions:feature-map:v1") throw new Error("Feature map subpath export failed");
`;
  writeFileSync(join(temporary, "consumer.mjs"), main + node);
  execFileSync(process.execPath, ["consumer.mjs"], { cwd: temporary });
  writeFileSync(join(temporary, "typed.ts"), `
import { featureMapSchemaV1, type Proof, type SubFeature } from "@superfunctions/feature-map";
const title: string = featureMapSchemaV1.title;
// @ts-expect-error The packaged schema value must have an inferred type.
const count: number = featureMapSchemaV1.title;
declare const subFeature: SubFeature;
const baseProof: Proof = subFeature.paths.success;
// @ts-expect-error Custom proofs may be absent.
const customProof: Proof = subFeature.paths["custom:retry"];
`);
  const require = createRequire(import.meta.url);
  for (const resolution of [["--module", "NodeNext"], ["--moduleResolution", "node10"]]) {
    execFileSync(process.execPath, [
      require.resolve("typescript/bin/tsc"), "--strict", "--noEmit", ...resolution, "typed.ts",
    ], { cwd: temporary, stdio: "inherit" });
  }
  await build({
    stdin: { contents: main, loader: "js", resolveDir: temporary },
    bundle: true,
    platform: "browser",
    write: false,
  });
  console.log(`Verified ${packed.filename} in Node ${process.version} and bundled its root export for browsers.`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
