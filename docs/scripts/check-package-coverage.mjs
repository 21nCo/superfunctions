import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import {
  buildFunctionIndex,
  hasFunctionDirectory,
  missingFunctionRows,
  packageKey,
  publicFunctionSites,
  readDocsContent,
  readOptionalText,
  readPackagePage,
  readPublicOwners,
  readPublicReleases,
  readSharedPackageDirectories,
  readSharedPythonName,
  readStatuses,
  requirePackageRegistration,
} from "./content.mjs";

// Discover manifests even before their packages have entries in the public release list.
async function readSharedManifests(root) {
  const directories = await readSharedPackageDirectories(root);
  const packages = await Promise.all(directories.map(async (directory) => {
    const path = `packages/${directory}`;
    const manifest = await readOptionalText(join(root, path, "package.json"));
    const pythonName = await readSharedPythonName(root, directory);
    const entries = [];
    if (manifest !== null) {
      const { name } = JSON.parse(manifest);
      if (typeof name !== "string" || !name.trim()) throw new Error(`Missing package name in ${path}/package.json`);
      entries.push({ path, name, registry: "npm" });
    }
    if (pythonName !== null) entries.push({ path, name: pythonName, registry: "pypi" });
    return entries;
  }));
  return packages.flat();
}

export async function checkPackageCoverage(root = repoRoot, products = docsProducts) {
  const [owners, readme, content, packages] = await Promise.all([
    readPublicOwners(root),
    readFile(join(root, "README.md"), "utf8"),
    readDocsContent(join(root, "docs/content/docs")),
    readSharedManifests(root),
  ]);

  const registrations = { releases: await readPublicReleases(owners, root), publicPython: owners.python };
  const documented = new Set();
  const invalidPages = [];
  for (const path of Object.keys(content).sort()) {
    if (!/^packages\/.*\.mdx?$/.test(path)) continue;
    try {
      const page = readPackagePage(path, content[path]);
      if (!page) continue;
      requirePackageRegistration(page.name, page.registry, registrations);
      documented.add(packageKey(page.name, page.registry));
    } catch (error) {
      invalidPages.push({ path, message: error.message });
    }
  }
  const missingPackages = packages.filter(({ name, registry }) => !documented.has(packageKey(name, registry)));

  const sites = publicFunctionSites(products, owners.paths);
  const functions = hasFunctionDirectory(content) ? buildFunctionIndex(readStatuses(readme), sites) : [];
  const missingFunctions = missingFunctionRows(new Set(functions.map(({ slug }) => slug)), sites).sort();
  const ok = missingPackages.length === 0 && missingFunctions.length === 0 && invalidPages.length === 0;
  return { ok, missingPackages, missingFunctions, invalidPages };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values: { report } } = parseArgs({ options: { report: { type: "boolean" } } });
  const { ok, missingPackages, missingFunctions, invalidPages } = await checkPackageCoverage();
  const gaps = [
    ...invalidPages.map(({ path, message }) => `Invalid package page: ${path}: ${message}`),
    ...missingPackages.map(({ path, name, registry }) => `Missing package page: ${path} (${name}, ${registry})`),
    ...missingFunctions.map((slug) => `Missing function directory entry: ${slug}`),
  ];
  console.log(ok ? "Package pages and function directory are complete." : gaps.join("\n"));
  if (invalidPages.length || (!ok && !report)) process.exitCode = 1;
}
