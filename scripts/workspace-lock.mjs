import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PNPM_FILES = ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs"];
const require = createRequire(import.meta.url);

export function parsePnpmLockDocuments(source, parseAllDocuments = require("yaml").parseAllDocuments) {
  const documents = parseAllDocuments(source).map((doc) => {
    if (doc.errors.length) throw doc.errors[0];
    return doc.toJS();
  });
  const lock = documents.at(-1);
  if (!lock?.importers?.["."] || !lock.packages || !lock.snapshots) {
    throw new Error("pnpm-lock.yaml is missing its root importer, packages or snapshots");
  }
  return documents;
}

export function parsePnpmLock(source, parseAllDocuments) {
  return parsePnpmLockDocuments(source, parseAllDocuments).at(-1);
}

export function readPnpmLock(root, parseAllDocuments) {
  return parsePnpmLock(readFileSync(path.join(root, PNPM_FILES[0]), "utf8"), parseAllDocuments);
}

const fields = ["dependencies", "optionalDependencies", "devDependencies"];
const registryVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;

export function workspaceLinks(lock, directory, groups = fields) {
  const importer = lock.importers[directory];
  if (!importer) throw new Error(`Missing pnpm importer for ${directory}`);
  const links = new Map();
  for (const group of groups) {
    for (const [name, { version }] of Object.entries(importer[group] ?? {})) {
      if (version.startsWith("link:")) {
        links.set(name, path.posix.normalize(path.posix.join(directory, version.slice(5))));
      }
    }
  }
  return links;
}

// The CI Plan installs just Turbo and YAML, so it must be able to find their locked root versions before installation.
// This accepts pnpm's generated scalar lines and fails closed on links, aliases and missing or ambiguous versions.
export function rootRegistryVersion(source, dependency) {
  const importer = /^importers:\r?\n\s*\r?\n  \.:\r?\n((?: {4}[^\n]*\n|\r?\n)*)/m;
  const escape = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const entry = new RegExp(`^ {6}${escape(dependency)}:\\r?\\n {8}specifier: [^\\n]+\\n {8}version: ([^\\s(]+)`, "gm");
  const project = source.split(/^---[ \t]*\r?$/m).at(-1);
  const matches = [...(project.match(importer)?.[1] ?? "").matchAll(entry)];
  if (matches.length !== 1 || !registryVersion.test(matches[0][1])) {
    throw new Error(`Expected one registry version for ${dependency} in the pnpm root importer`);
  }
  return matches[0][1];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(rootRegistryVersion(readFileSync(PNPM_FILES[0], "utf8"), process.argv[2]));
}

function resolvedTarget(from, name, version, snapshots) {
  if (version.startsWith("link:")) {
    return path.posix.normalize(path.posix.join(from || ".", version.slice(5)));
  }
  if (Object.hasOwn(snapshots, version)) return version; // An npm alias has the actual package name in its resolution.
  return `${name}@${version}`;
}

/** Converts pnpm's importer and snapshot references to an explicit graph for the lockfile checks. */
export function pnpmPackageGraph(lock) {
  const packages = {};
  for (const [directory, importer] of Object.entries(lock.importers)) {
    const from = directory === "." ? "" : directory;
    const targets = {};
    const entry = { ...importer, targets };
    for (const group of fields) {
      if (!importer[group]) continue;
      entry[group] = {};
      for (const [name, { specifier, version }] of Object.entries(importer[group])) {
        entry[group][name] = specifier;
        targets[name] = resolvedTarget(from, name, version, lock.snapshots);
      }
    }
    packages[from] = entry;
  }

  for (const [key, snapshot] of Object.entries(lock.snapshots)) {
    const id = key.split("(")[0];
    const splitAt = id.indexOf("@", 1);
    const name = id.slice(0, splitAt);
    const version = id.slice(splitAt + 1);
    const metadata = lock.packages[id];
    if (!metadata) throw new Error(`Missing pnpm package for snapshot ${key}`);
    const targets = {};
    for (const group of fields) {
      for (const [packageName, resolved] of Object.entries(snapshot[group] ?? {})) {
        targets[packageName] = resolvedTarget("", packageName, resolved, lock.snapshots);
      }
    }
    packages[key] = { ...metadata, ...snapshot, name, version, targets };
  }

  return { lockfileVersion: lock.lockfileVersion, settings: {
    ...lock.settings,
    overrides: lock.overrides,
    packageExtensionsChecksum: lock.packageExtensionsChecksum,
    pnpmfileChecksum: lock.pnpmfileChecksum,
    patchedDependencies: lock.patchedDependencies,
    catalogs: lock.catalogs,
  }, packages };
}
