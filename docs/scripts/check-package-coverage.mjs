import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import {
  hasFunctionDirectory,
  missingFunctionRows,
  packageKey,
  publicFunctionSites,
  readDocsContent,
  readNpmManifest,
  readPackagePage,
  readPublicOwners,
  readPublicReleases,
  readSharedManifests,
  readStatuses,
  resolveCliFrontDoor,
  resolvePackageSource,
} from "./content.mjs";

export async function checkPackageCoverage(root = repoRoot, products = docsProducts) {
  const [owners, readme, content, packages] = await Promise.all([
    readPublicOwners(root),
    readFile(join(root, "README.md"), "utf8"),
    readDocsContent(join(root, "docs/content/docs")),
    readSharedManifests(root),
  ]);

  const sources = {
    releases: await readPublicReleases(owners, root),
    publicPython: owners.python,
    sharedManifests: packages,
    readManifest: (path) => readNpmManifest(path, root),
  };
  const documented = new Set();
  const invalidPages = [];
  for (const path of Object.keys(content).sort()) {
    if (!/^packages\/.*\.mdx?$/.test(path)) continue;
    try {
      const page = readPackagePage(path, content[path]);
      if (!page) continue;
      await resolvePackageSource(page.name, page.registry, sources);
      if (page.cliFrontDoor) {
        await resolveCliFrontDoor(page.cliFrontDoor, page.name, sources);
        documented.add(packageKey(page.cliFrontDoor, "npm"));
      }
      documented.add(packageKey(page.name, page.registry));
    } catch (error) {
      invalidPages.push({ path, message: error.message });
    }
  }
  const missingPackages = packages.filter(({ name, registry }) => !documented.has(packageKey(name, registry)));

  const sites = publicFunctionSites(products, owners.paths);
  let missingFunctions = [];
  try {
    const listed = hasFunctionDirectory(content) ? readStatuses(readme) : new Map();
    missingFunctions = missingFunctionRows(listed, sites).sort();
  } catch (error) {
    invalidPages.push({ path: "README.md", message: error.message });
  }
  const ok = missingPackages.length === 0 && missingFunctions.length === 0 && invalidPages.length === 0;
  return { ok, missingPackages, missingFunctions, invalidPages };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: { report } } = parseArgs({ options: { report: { type: "boolean" } } });
  const { ok, missingPackages, missingFunctions, invalidPages } = await checkPackageCoverage();
  const gaps = [
    ...invalidPages.map(({ path, message }) =>
      `${path === "README.md" ? "Invalid function status table" : "Invalid package page"}: ${path}: ${message}`),
    ...missingPackages.map(({ path, name, registry }) => `Missing package page: ${path} (${name}, ${registry})`),
    ...missingFunctions.map((slug) => `Missing function directory entry: ${slug}`),
  ];
  console.log(ok ? "Package pages and function directory are complete." : gaps.join("\n"));
  if (invalidPages.length || (!ok && !report)) process.exitCode = 1;
}
