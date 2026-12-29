import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { buildRoute, stripSourceExtension } from "@docsfn/core";
import matter from "gray-matter";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import { assertYamlFrontMatter } from "../../scripts/docs-site/front-matter.mjs";
import { findInternalTerms } from "../../scripts/docs-site/internal-terms.mjs";
import { canonicalPythonName as pythonKey } from "../../scripts/owners.mjs";
import { exportEntries, literalTargets } from "../../scripts/package-exports.mjs";
import docsConfig from "../docsfn.config.mjs";

const read = (path) => readFile(join(repoRoot, path), "utf8");
const packageKey = (name, registry) => `${registry}:${registry === "pypi" ? pythonKey(name) : name}`;

/** What the public repository owns. CI validates this file, so it is only read here. */
export async function readPublicOwners() {
  const { paths, releases, python } = JSON.parse(await read("superfunctions.owners.json"));
  return {
    paths: new Set(Object.keys(paths)),
    releases: new Set(Object.keys(releases)),
    python: new Set(Object.keys(python).map(pythonKey)),
  };
}

/** The release packages the public repository publishes. */
export async function readPublicReleases(owners) {
  return JSON.parse(await read("release-packages.json")).filter(({ slug }) => owners.releases.has(slug));
}

export async function readSharedPackages(owners, releases) {
  // Load the CLI module in Node so Vite's config bundle does not inline its shebang.
  const { pyprojectName } = await import(new URL("../../scripts/verify-owners.mjs", import.meta.url).href);
  const directories = await readdir(join(repoRoot, "packages"), { withFileTypes: true });
  const byPath = new Map(releases.map((release) => [release.path, release.name]));
  return Promise.all(directories.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort().map(async (directory) => {
    const path = `packages/${directory}`;
    const npm = byPath.get(path);
    if (npm) return { directory, name: npm, registry: "npm" };

    const file = `${path}/pyproject.toml`;
    const project = await read(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (project !== null) {
      const name = pyprojectName(project, file);
      if (name && owners.python.has(pythonKey(name))) return { directory, name, registry: "pypi" };
    }
    return { directory };
  }));
}

/**
 * What a Python project lets an app import, read from its wheel packages: the names in `__all__`, or the public
 * modules of a package that has no `__all__` of its own.
 */
export async function readPythonExports(path, readSource = read) {
  const { parseToml } = await import(new URL("../../scripts/verify-owners.mjs", import.meta.url).href);
  const file = `${path}/pyproject.toml`;
  const { document } = parseToml(await readSource(file), {
    fail: (line, reason) => new Error(`${file}:${line}: ${reason}`),
  });
  const packages = document.tool?.hatch?.build?.targets?.wheel?.packages;
  if (!Array.isArray(packages) || !packages.length) throw new Error(`${file} names no wheel packages`);
  return (await Promise.all(packages.map(async (directory) => {
    const module = directory.split("/").at(-1);
    const entry = `${path}/${directory}/__init__.py`;
    const names = /^__all__\s*=\s*\[([^\]]*)\]/m.exec(await readSource(entry))?.[1].replaceAll(/#.*/g, "");
    if (names !== undefined) {
      if (!/^\s*(?:(["'])\w+\1\s*(?:,\s*|$))*$/.test(names)) throw new Error(`Cannot read __all__ in ${entry}`);
      return Array.from(names.matchAll(/\w+/g), ([name]) => `${module}.${name}`);
    }
    const files = await readdir(join(repoRoot, path, directory), { recursive: true });
    return files.map((name) => /^([a-z]\w*)(?:\.py|[\\/]__init__\.py)$/i.exec(name)?.[1]).filter(Boolean).sort()
      .map((name) => `${module}.${name}`);
  }))).flat();
}

export async function readDocsContent(directory) {
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  return Object.fromEntries(await Promise.all(files
    .filter((file) => file.isFile() && /\.(md|mdx|json|yaml|yml)$/.test(file.name))
    .map(async (file) => {
      const path = join(file.parentPath, file.name);
      return [relative(directory, path).split(sep).join("/"), await readFile(path, "utf8")];
    })));
}

export function readStatuses(readme) {
  const functions = new Map();
  let group = "";
  let inStatusTable = false;
  for (const line of readme.split(/\r?\n/)) {
    if (line.startsWith("## ")) group = line.slice(3).trim();
    if (/^\|\s*Function\s*\|\s*Status\s*\|\s*Description\s*\|$/.test(line)) {
      inStatusTable = true;
      continue;
    }
    if (!line.startsWith("|")) inStatusTable = false;
    if (!inStatusTable) continue;
    const [, label, status, description] = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    const name = /^(?:\[)?([a-z]+fn)(?:\]|$)/i.exec(label)?.[1];
    if (!name) continue;
    const slug = name.toLowerCase();
    if (!status || !description || functions.has(slug)) {
      throw new Error(`Invalid or duplicate README status row for ${name}`);
    }
    functions.set(slug, {
      slug, group, name: name[0].toUpperCase() + name.slice(1, -2) + "Fn",
      status, description: description.split(/<br\s*\/?\s*>/i)[0],
    });
  }
  return functions;
}

export function publicFunctionSites(products, publicPaths) {
  return Object.entries(products).filter(([slug, product]) =>
    product.hosts.live && product.directoryVisibility !== "hidden" && publicPaths.has(slug),
  );
}

export function assertFunctionCoverage(statuses, sites) {
  const missing = sites.filter(([slug, product]) =>
    !statuses.has(slug) && product.directoryVisibility !== "while-listed",
  ).map(([slug]) => slug);
  if (missing.length) {
    throw new Error(`Missing README function rows: ${missing.join(", ")}. Set directoryVisibility to "while-listed" before removing a function with live docs from the README.`);
  }
}

export function buildFunctionIndex(statuses, sites) {
  const hosts = new Map(sites);
  return Array.from(statuses.values()).filter(({ slug }) => hosts.has(slug)).map((entry) => ({
    ...entry, href: `https://${hosts.get(entry.slug).hosts.live}/docs`,
  }));
}

function renderFunctionIndex(functions, content) {
  const sections = new Map();
  for (const item of functions) {
    if (!sections.has(item.group)) sections.set(item.group, []);
    const primer = ["md", "mdx"].some((extension) =>
      [item.slug, `${item.slug}/index`].some((page) => Object.hasOwn(content, `functions/${page}.${extension}`)));
    const docs = primer
      ? `[Primer](/docs/functions/${item.slug}) · [Docs](${item.href})`
      : `[Docs](${item.href})`;
    sections.get(item.group).push(`| ${item.name} | ${item.status} | ${item.description} | ${docs} |`);
  }
  return [
    `Browse ${functions.length} functions with public documentation.`,
    ...Array.from(sections, ([group, rows]) => [
      `## ${group}`, "", "| Function | Status | Description | Documentation |",
      "| --- | --- | --- | --- |", ...rows,
    ].join("\n")),
  ].join("\n\n");
}

async function registryMetadata(registry, name, endpoint, fetchRegistry, headers) {
  const response = await fetchRegistry(endpoint, { signal: AbortSignal.timeout(15_000), headers });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Cannot read ${registry} metadata for ${name} (HTTP ${response.status})`);
  return response.json();
}

function publishedVersion(version, registry, name) {
  if (typeof version !== "string" || !/^[\w.+!-]+$/.test(version)) {
    throw new Error(`Missing or invalid published version for ${name} on ${registry}`);
  }
  return version;
}

const isNpmPrerelease = (version) => version.split("+", 1)[0].includes("-");

export async function registryRelease(registry, name, fetchRegistry = fetch) {
  const key = encodeURIComponent(name);
  if (registry === "pypi") {
    const url = `https://pypi.org/project/${key}/`;
    const metadata = await registryMetadata(registry, name, `https://pypi.org/pypi/${key}/json`, fetchRegistry);
    return { url, version: metadata === null ? null : publishedVersion(metadata.info?.version, registry, name) };
  }

  const url = `https://www.npmjs.com/package/${name}`;
  const endpoint = `https://registry.npmjs.org/${key}`;
  const latest = await registryMetadata(registry, name, `${endpoint}/latest`, fetchRegistry);
  if (latest !== null && latest.version !== "0.0.0") {
    const version = publishedVersion(latest.version, registry, name);
    return { url, version, ...(isNpmPrerelease(version) && { prerelease: true, tag: "latest" }) };
  }

  // A reserved name can have a placeholder at latest while another tag offers an actual prerelease.
  const metadata = await registryMetadata(registry, name, endpoint, fetchRegistry, {
    Accept: "application/vnd.npm.install-v1+json",
  });
  const tags = Object.entries(metadata?.["dist-tags"] ?? {});
  const prerelease = tags.find(([tag, version]) =>
    tag !== "latest" && /^[a-z0-9._-]+$/i.test(tag) &&
    typeof version === "string" && isNpmPrerelease(version) && Object.hasOwn(metadata?.versions ?? {}, version),
  );
  if (prerelease) {
    const [tag, version] = prerelease;
    return { url, version: publishedVersion(version, registry, name), prerelease: true, tag };
  }
  if (Object.keys(metadata?.versions ?? {}).some((version) => version !== "0.0.0")) {
    return { url, version: null, noLatest: true };
  }
  return { url, version: null, ...(latest !== null && { placeholder: true }) };
}

function releaseLabel({ url, version, tag, prerelease, noLatest, placeholder }) {
  if (prerelease) return `Prerelease [${version}](${url}) (${tag})`;
  if (noLatest) return `[No latest release](${url})`;
  if (placeholder) return "Name reserved";
  return version === null ? "Not published" : `[${version}](${url})`;
}

function packageRenderer({ sharedPackages, releases, publicPython, readManifest, readPythonProject, fetchRegistry }) {
  const lookups = new Map();
  return function facts(name, registry) {
    const key = packageKey(name, registry);
    if (!lookups.has(key)) lookups.set(key, (async () => {
      let exports = [];
      if (registry === "npm") {
        const release = releases.find((entry) => entry.name === name);
        if (!release) throw new Error(`Unknown workspace package ${name}`);
        const manifest = await readManifest(release.path);
        if (manifest.name !== name) throw new Error(`Package manifest does not match ${name}`);
        exports = Object.entries(exportEntries(manifest.exports ?? manifest.main))
          .filter(([, target]) => literalTargets(target).length > 0)
          .map(([entry]) => entry === "." ? name : `${name}/${entry.slice(2)}`);
      } else if (registry !== "pypi" || !publicPython.has(pythonKey(name))) {
        throw new Error(`Unknown package ${name} on ${registry}`);
      } else {
        const shared = sharedPackages.find((entry) => entry.registry === "pypi" && pythonKey(entry.name) === pythonKey(name));
        if (shared && readPythonProject) exports = await readPythonProject(`packages/${shared.directory}`);
      }
      return { exports, release: await registryRelease(registry, name, fetchRegistry) };
    })());
    return lookups.get(key);
  };
}

async function renderPackageMap(sharedPackages, packagePages, publishedFacts) {
  const rows = await Promise.all(sharedPackages.map(async ({ directory, name, registry }) => {
    if (!name) return `| \`${directory}\` | — | — | No registry package |`;
    const { release } = await publishedFacts(name, registry);
    const href = packagePages.get(packageKey(name, registry));
    const title = href ? `[\`${name}\`](${href})` : `\`${name}\``;
    return `| \`${directory}\` | ${title} | ${registry === "npm" ? "npm" : "PyPI"} | ${releaseLabel(release)} |`;
  }));
  return ["| Directory | Package | Registry | Release |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

export async function renderDocsContent(content, { functions, sharedPackages = [], ...packages }) {
  const visible = new Set(functions.map(({ slug }) => slug));
  const publishedFacts = packageRenderer({ sharedPackages, ...packages });
  const rendered = await Promise.all(Object.entries(content).map(async ([path, text]) => {
    // A function's page, or everything in its folder.
    const primer = /^functions\/([^/]+)(?:\.mdx?$|\/)/.exec(path);
    if (primer && primer[1] !== "index" && !visible.has(primer[1])) return;
    if (path === "functions/index.md") {
      if (!text.includes("<!-- functions -->")) throw new Error("Function index must include its directory");
      const index = text.replace("<!-- functions -->", () => renderFunctionIndex(functions, content));
      // The deploy check reads the pages before the README's descriptions are in them.
      const [term] = findInternalTerms(index, { site: "superfunctions" });
      if (term) throw new Error(`The function index carries internal text from README.md: "${term.match}" (${term.hint})`);
      return [path, index];
    }
    if (!/\.mdx?$/.test(path)) return [path, text];
    assertYamlFrontMatter(text, path);
    const page = matter(text);
    if (!Object.hasOwn(page.data, "package")) return [path, text];
    const { package: name, registry = "npm", ...frontmatter } = page.data;
    if (typeof name !== "string" || !/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)) {
      throw new Error(`Invalid package name in ${path}`);
    }
    if (!page.content.includes("<!-- package-facts -->")) throw new Error(`Missing package facts marker in ${path}`);
    const { exports, release } = await publishedFacts(name, registry);
    const label = releaseLabel(release);
    const body = [
      release.version !== null && !release.prerelease ? `Published version: ${label}` : `Status: ${label}`,
      ...(exports.length ? ["## Package exports", exports.map((entry) => `- \`${entry}\``).join("\n")] : []),
    ].join("\n\n");
    const data = { ...frontmatter, title: name };
    const link = buildRoute({
      collection: "docs", sourcePath: stripSourceExtension(path), frontmatter: data, config: docsConfig,
    }).path;
    return [path, matter.stringify(page.content.replace("<!-- package-facts -->", () => body), data), {
      key: packageKey(name, registry), link,
    }];
  }));
  const files = rendered.filter(Boolean);
  const result = Object.fromEntries(files);
  const packagePages = new Map(files.filter(([, , page]) => page).map(([, , { key, link }]) => [key, link]));
  const pythonPackages = sharedPackages.filter(({ registry }) => registry === "pypi");
  for (const [path, listed] of [["packages/index.md", sharedPackages], ["packages/python/index.md", pythonPackages]]) {
    if (!result[path]?.includes("<!-- package-map -->")) continue;
    const table = await renderPackageMap(listed, packagePages, publishedFacts);
    result[path] = result[path].replace("<!-- package-map -->", () => table);
  }
  return result;
}

export async function buildDocsContent(directory, watchFile = () => {}) {
  const owners = await readPublicOwners();
  const [readme, releases, content] = await Promise.all([
    read("README.md"), readPublicReleases(owners), readDocsContent(directory),
  ]);
  const statuses = readStatuses(readme);
  const sites = publicFunctionSites(docsProducts, owners.paths);
  assertFunctionCoverage(statuses, sites);
  return renderDocsContent(content, {
    functions: buildFunctionIndex(statuses, sites),
    sharedPackages: await readSharedPackages(owners, releases),
    releases,
    publicPython: owners.python,
    readManifest: async (path) => {
      const manifest = join(path, "package.json");
      watchFile(join(repoRoot, manifest));
      return JSON.parse(await read(manifest));
    },
    readPythonProject: (path) => readPythonExports(path, (file) => {
      watchFile(join(repoRoot, file));
      return read(file);
    }),
  });
}
