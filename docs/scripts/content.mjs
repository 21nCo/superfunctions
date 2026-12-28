import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import matter from "gray-matter";
import { docsProducts, repoRoot } from "../../scripts/cloudflare-docs/config.mjs";
import { assertYamlFrontMatter } from "../../scripts/docs-site/front-matter.mjs";
import { findInternalTerms } from "../../scripts/docs-site/internal-terms.mjs";

const read = (path) => readFile(join(repoRoot, path), "utf8");
const pythonKey = (name) => name.toLowerCase().replaceAll(/[-_.]+/g, "-");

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

export async function registryRelease(registry, name, fetchRegistry = fetch) {
  const npm = registry === "npm";
  const key = encodeURIComponent(name);
  const endpoint = npm ? `https://registry.npmjs.org/${key}/latest` : `https://pypi.org/pypi/${key}/json`;
  const url = npm ? `https://www.npmjs.com/package/${name}` : `https://pypi.org/project/${key}/`;
  const response = await fetchRegistry(endpoint, { signal: AbortSignal.timeout(15_000) });
  if (response.status === 404) return { url, version: null };
  if (!response.ok) throw new Error(`Cannot read ${registry} metadata for ${name} (HTTP ${response.status})`);
  const metadata = await response.json();
  const version = npm ? metadata.version : metadata.info?.version;
  if (typeof version !== "string" || !/^[\w.+!-]+$/.test(version)) {
    throw new Error(`Missing or invalid published version for ${name} on ${registry}`);
  }
  return { url, version };
}

const hasTarget = (value) => typeof value === "string" ||
  Boolean(value) && typeof value === "object" && Object.values(value).some(hasTarget);

function publicEntries({ main, exports = main }) {
  const bySubpath = exports && typeof exports === "object" && Object.keys(exports).some((key) => key.startsWith("."));
  return Object.entries(bySubpath ? exports : { ".": exports }).filter(([, target]) => hasTarget(target)).map(([entry]) => entry);
}

function packageRenderer({ releases, publicPython, readManifest, fetchRegistry }) {
  const lookups = new Map();
  return function facts(name, registry) {
    const key = `${registry}:${name}`;
    if (!lookups.has(key)) lookups.set(key, (async () => {
      let exports = [];
      let title = name;
      if (registry === "npm") {
        const release = releases.find((entry) => entry.name === name);
        if (!release) throw new Error(`Unknown workspace package ${name}`);
        const manifest = await readManifest(release.path);
        if (manifest.name !== name) throw new Error(`Package manifest does not match ${name}`);
        title = manifest.name;
        exports = publicEntries(manifest).map((entry) => entry === "." ? name : `${name}/${entry.slice(2)}`);
      } else if (registry !== "pypi" || !publicPython.has(pythonKey(name))) {
        throw new Error(`Unknown package ${name} on ${registry}`);
      }
      const { url, version } = await registryRelease(registry, title, fetchRegistry);
      return {
        title,
        body: [
          version === null ? "Status: Not published" : `Published version: [${version}](${url})`,
          ...(exports.length ? ["## Package exports", exports.map((entry) => `- \`${entry}\``).join("\n")] : []),
        ].join("\n\n"),
      };
    })());
    return lookups.get(key);
  };
}

export async function renderDocsContent(content, { functions, ...packages }) {
  const visible = new Set(functions.map(({ slug }) => slug));
  const publishedFacts = packageRenderer(packages);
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
    const { title, body } = await publishedFacts(name, registry);
    return [path, matter.stringify(page.content.replace("<!-- package-facts -->", () => body), { ...frontmatter, title })];
  }));
  return Object.fromEntries(rendered.filter(Boolean));
}

export async function buildDocsContent(directory) {
  const owners = await readPublicOwners();
  const [readme, releases, content] = await Promise.all([
    read("README.md"), readPublicReleases(owners), readDocsContent(directory),
  ]);
  return renderDocsContent(content, {
    functions: buildFunctionIndex(readStatuses(readme), publicFunctionSites(docsProducts, owners.paths)),
    releases,
    publicPython: owners.python,
    readManifest: async (path) => JSON.parse(await read(join(path, "package.json"))),
  });
}
