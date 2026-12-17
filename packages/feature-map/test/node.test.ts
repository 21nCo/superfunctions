import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { stringify } from "yaml";
import { loadFeatureMaps } from "../src/node.js";
import { pathKinds } from "../src/types.js";

let scratch: string;
let root: string;
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "feature-map-test-"));
  root = path.join(scratch, "repo");
  await mkdir(path.join(root, "docs/features"), { recursive: true });
  await mkdir(path.join(root, "flows"));
  await writeFile(path.join(root, "flows/run.yml"), "version: 1\n");
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

function mapText(id: string, shift: number, flow = "flows/run.yml") {
  const proofs = [{ flow }, { manual: "Verify in the UI" }, { notApplicable: "Only offline" }];
  const feature = { schemaVersion: 1, id, title: id, ownedPaths: ["src/**"], entryPoints: ["Open Files"], subFeatures:
    [0, 1, 2].map((offset) => ({
      id: `mode-${offset}`,
      title: "Browse",
      reach: "Open Files",
      paths: Object.fromEntries(pathKinds.map((kind, index) => [kind, proofs[(index + shift + offset) % proofs.length]])),
    })),
  };
  return `---\n${stringify(feature)}---\n`;
}

it("loads a two-feature checkout and hashes sorted paths and raw bytes", async () => {
  const files = ["browse", "upload"].map((id, index) => [id, mapText(id, index)] as const);
  for (const [id, body] of [...files].reverse()) await writeFile(path.join(root, "docs/features", `${id}.md`), body);
  await writeFile(path.join(root, "docs/features/_README.md"), "Documentation only");
  const digest = createHash("sha256");
  for (const [id, body] of files) digest.update(`docs/features/${id}.md\0${createHash("sha256").update(body).digest("hex")}\n`);
  const first = await loadFeatureMaps(root);
  expect(first.ok).toBe(true);
  expect(first.maps.map((map) => map.id)).toEqual(["browse", "upload"]);
  expect(first.mapsDigest).toBe(digest.digest("hex"));
  expect(await loadFeatureMaps(root)).toEqual(first);
  await writeFile(path.join(root, "docs/features/browse.md"), `${files[0]![1]}\n`);
  expect((await loadFeatureMaps(root)).mapsDigest).not.toBe(first.mapsDigest);
});

it("checks flows are files inside the checkout", async () => {
  const file = path.join(root, "docs/features/files.md");
  const external = path.join(scratch, "external.yml");
  await writeFile(external, "");
  await symlink(external, path.join(root, "flows/outside.yml"));
  await symlink("loop.yml", path.join(root, "flows/loop.yml"));
  for (const invalid of ["flows/missing.yml", "flows/outside.yml", "flows/loop.yml", `flows/${"x".repeat(260)}.yml`, "flows"]) {
    await writeFile(file, mapText("files", 0, invalid));
    const result = await loadFeatureMaps(root);
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toMatchObject({
      code: "FEATURE_MAP_FLOW_NOT_FOUND",
      path: "subFeatures[0].paths.success.flow",
      detail: { file: "docs/features/files.md", message: invalid },
    });
  }
});

it("supports a custom root and rejects a root escaping the checkout", async () => {
  expect((await loadFeatureMaps(root, { root: "empty" })).maps).toEqual([]);
  await symlink(scratch, path.join(root, "outside"));
  await expect(loadFeatureMaps(root, { root: "outside" })).rejects.toThrow("outside the checkout");
  await expect(loadFeatureMaps(root, { root: "outside/missing" })).rejects.toThrow("outside the checkout");
  await expect(loadFeatureMaps(root, { root: "../maps" })).rejects.toThrow("repository-relative");
});
