import { createHash } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isRelativePath } from "./paths.js";
import { parseFeatureMap } from "./validate.js";
import type { FeatureMap, FeatureMapFailure } from "./types.js";

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function inside(repo: string, candidate: string): Promise<string | undefined> {
  try {
    const actual = await realpath(candidate);
    const relative = path.relative(repo, actual);
    return relative === "" || isRelativePath(relative.split(path.sep).join("/")) ? actual : undefined;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface LoadedFeatureMaps {
  ok: boolean;
  maps: FeatureMap[];
  mapsDigest: string;
  failures: FeatureMapFailure[];
}

export async function loadFeatureMaps(repoRoot: string, { root = "docs/features" }: { root?: string } = {}): Promise<LoadedFeatureMaps> {
  if (!isRelativePath(root)) throw new TypeError("Feature map root must be a repository-relative POSIX path");
  const repo = await realpath(repoRoot);
  const requested = path.join(repo, root);
  const directory = await inside(repo, requested);
  if (directory === undefined) {
    // Distinguish an absent directory from a symlink pointing outside the checkout.
    try {
      await realpath(requested);
    } catch (error) {
      if (isMissing(error)) return { ok: true, maps: [], mapsDigest: sha256(""), failures: [] };
      throw error;
    }
    throw new TypeError("Feature map root is outside the checkout");
  }

  const maps: FeatureMap[] = [];
  const failures: FeatureMapFailure[] = [];
  const digest = createHash("sha256");
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && !entry.name.startsWith("_") && entry.name.endsWith(".md"))
    .map((entry) => entry.name).sort();

  for (const file of files) {
    const relative = `${root}/${file}`;
    const source = await inside(repo, path.join(directory, file));
    if (source === undefined || !(await stat(source)).isFile()) {
      failures.push({ code: "FEATURE_MAP_PARSE", detail: { file: relative, message: "Expected a map file inside the checkout" } });
      continue;
    }
    const bytes = await readFile(source);
    digest.update(`${relative}\0${sha256(bytes)}\n`);
    const parsed = parseFeatureMap(bytes.toString("utf8"), { path: relative });
    if (!parsed.ok) {
      failures.push(...parsed.failures.map((failure) => ({
        ...failure,
        detail: { ...failure.detail, file: relative },
      })));
      continue;
    }

    maps.push(parsed.map);
    for (const [index, sub] of parsed.map.subFeatures.entries()) {
      for (const [kind, proof] of Object.entries(sub.paths)) {
        if (!("flow" in proof)) continue;
        const flow = await inside(repo, path.join(repo, proof.flow));
        if (flow === undefined || !(await stat(flow)).isFile()) {
          failures.push({
            code: "FEATURE_MAP_FLOW_NOT_FOUND",
            path: `subFeatures[${index}].paths.${kind}.flow`,
            detail: { kind, file: relative, message: proof.flow },
          });
        }
      }
    }
  }
  return { ok: failures.length === 0, maps, mapsDigest: digest.digest("hex"), failures };
}
