import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";

function npm(args, cwd = process.cwd()) {
  const options = { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] };
  const npmCli = process.env.npm_execpath;
  if (npmCli && isAbsolute(npmCli) && basename(npmCli) === "npm-cli.js") {
    return execFileSync(process.execPath, [npmCli, ...args], options);
  }
  if (process.platform === "win32") {
    const bundledNpm = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    return execFileSync(process.execPath, [bundledNpm, ...args], options);
  }
  return execFileSync("npm", args, options);
}

const temporary = mkdtempSync(join(tmpdir(), "feature-map-packed-"));
try {
  const staging = join(temporary, "package");
  mkdirSync(staging);
  for (const entry of ["package.json", "README.md", "schema"]) {
    cpSync(entry, join(staging, entry), { recursive: true });
  }
  npm(["run", "build", "--", "--outDir", join(staging, "dist")]);
  const [packed] = JSON.parse(npm(["pack", "--json", "--pack-destination", temporary, "--ignore-scripts"], staging));
  writeFileSync(join(temporary, "package.json"), JSON.stringify({ name: "test-feature-map-consumer", private: true, type: "module" }));
  npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", join(temporary, packed.filename)], temporary);
  const main = `
import { parseSubjectId, validateFeatureMap, featureMapSchemaV1 } from "@superfunctions/feature-map";
if (!parseSubjectId("files/upload#success") || validateFeatureMap(null).ok || featureMapSchemaV1.title !== "Feature map v1") {
  throw new Error("Feature map root export failed");
}
`;
  const node = String.raw`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { loadFeatureMaps } from "@superfunctions/feature-map/node";
import schema from "@superfunctions/feature-map/schema/feature-map.v1.json" with { type: "json" };

assert.equal(schema.$id, "urn:superfunctions:feature-map:v1");
const map = {
  schemaVersion: 1,
  id: "files",
  title: "Files",
  ownedPaths: ["src/files/**"],
  entryPoints: ["Open Files"],
  subFeatures: [{
    id: "browse",
    title: "Browse",
    reach: "Open Files",
    paths: {
      success: { flow: "flows/browse.yml" },
      cancel: { manual: "Close the file picker" },
      error: { notApplicable: "Uses a local fixture" },
      empty: { manual: "Open an empty folder" },
      persistence: { manual: "Reopen Files" },
    },
  }],
};
await mkdir("docs/features", { recursive: true });
await mkdir("flows");
const mapFile = "docs/features/files.md";
const source = "---\n" + JSON.stringify(map) + "\n---\n";
await writeFile(mapFile, source);
await writeFile("flows/browse.yml", "version: 1\n");
const hash = (input) => createHash("sha256").update(input).digest("hex");
assert.deepEqual(await loadFeatureMaps(process.cwd()), {
  ok: true,
  maps: [map],
  mapsDigest: hash(mapFile + "\0" + hash(source) + "\n"),
  failures: [],
});
await unlink("flows/browse.yml");
assert.deepEqual((await loadFeatureMaps(process.cwd())).failures.map((failure) => failure.code), ["FEATURE_MAP_FLOW_NOT_FOUND"]);
`;
  writeFileSync(join(temporary, "consumer.mjs"), main + node);
  execFileSync(process.execPath, ["consumer.mjs"], { cwd: temporary });
  writeFileSync(join(temporary, "typed.ts"), `
import { featureMapSchemaV1, type Proof, type SubFeature } from "@superfunctions/feature-map";
import { loadFeatureMaps } from "@superfunctions/feature-map/node";
const title: string = featureMapSchemaV1.title;
// @ts-expect-error The packaged schema value must have an inferred type.
const count: number = featureMapSchemaV1.title;
declare const subFeature: SubFeature;
const baseProof: Proof = subFeature.paths.success;
// @ts-expect-error Custom proofs may be absent.
const customProof: Proof = subFeature.paths["custom:retry"];
// @ts-expect-error Each proof carries exactly one method.
const mixedProof: Proof = { flow: "flows/file.yml", manual: "Open Files" };
const loader: typeof loadFeatureMaps = loadFeatureMaps;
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
