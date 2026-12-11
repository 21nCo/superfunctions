import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { compareText, isRelativePath } from "./paths.js";
import { parseFeatureMap } from "./validate.js";
import type { FeatureMap, FeatureMapFailure } from "./types.js";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function isInside(repo: string, actual: string): boolean {
  const relative = path.relative(repo, actual);
  return relative === "" || isRelativePath(relative.split(path.sep).join("/"));
}

const inaccessibleFile = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG", "EACCES", "EPERM", "EISDIR"]);

async function checkoutFile(repo: string, candidate: string): Promise<string | undefined> {
  try {
    const actual = await realpath(candidate);
    return isInside(repo, actual) && (await stat(actual)).isFile() ? actual : undefined;
  } catch (error) {
    if (inaccessibleFile.has(errorCode(error) ?? "")) return undefined;
    throw error;
  }
}

async function mapDirectory(repo: string, root: string): Promise<string | undefined> {
  let directory = repo;
  for (const segment of root.split("/")) {
    const candidate = path.join(directory, segment);
    try {
      directory = await realpath(candidate);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      // An absent directory is normal. A dangling symlink is invalid configuration.
      try {
        await lstat(candidate);
      } catch (lookupError) {
        if (errorCode(lookupError) === "ENOENT") return undefined;
        throw lookupError;
      }
      throw error;
    }
    if (!isInside(repo, directory)) throw new TypeError("Feature map root is outside the checkout");
  }
  return directory;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readMapSource(repo: string, candidate: string): Promise<Buffer | undefined> {
  const source = await checkoutFile(repo, candidate);
  if (source === undefined) return undefined;
  try {
    return await readFile(source);
  } catch (error) {
    if (inaccessibleFile.has(errorCode(error) ?? "")) return undefined;
    throw error;
  }
}

async function checkFlows(repo: string, map: FeatureMap, file: string, failures: FeatureMapFailure[]) {
  for (const [index, sub] of map.subFeatures.entries()) {
    for (const [kind, proof] of Object.entries(sub.paths)) {
      if (proof?.flow === undefined) continue;
      const resolved = await checkoutFile(repo, path.join(repo, proof.flow));
      if (resolved === undefined) {
        failures.push({
          code: "FEATURE_MAP_FLOW_NOT_FOUND",
          path: `subFeatures[${index}].paths.${kind}.flow`,
          detail: { kind, file, message: proof.flow },
        });
      }
    }
  }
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
  const directory = await mapDirectory(repo, root);
  if (directory === undefined) return { ok: true, maps: [], mapsDigest: sha256(""), failures: [] };

  const maps: FeatureMap[] = [];
  const failures: FeatureMapFailure[] = [];
  const digest = createHash("sha256");
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && !entry.name.startsWith("_") && entry.name.endsWith(".md"))
    .map((entry) => entry.name).sort(compareText);

  for (const file of files) {
    const relative = `${root}/${file}`;
    const bytes = await readMapSource(repo, path.join(directory, file));
    if (bytes === undefined) {
      failures.push({ code: "FEATURE_MAP_PARSE", detail: { file: relative, message: "Expected a map file inside the checkout" } });
      continue;
    }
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
    await checkFlows(repo, parsed.map, relative, failures);
  }
  return { ok: failures.length === 0, maps, mapsDigest: digest.digest("hex"), failures };
}
