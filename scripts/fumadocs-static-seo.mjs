#!/usr/bin/env node
/**
 * Writes the static SEO and AI files for a fumadocs docs app (billfn, datafn,
 * hostfn, searchfn) into its public/ folder, so every host serves them next to
 * the pages (Vercel, `next start` and the Cloudflare static export):
 *
 *   /docs/sitemap.xml        every docs page on the site's canonical origin
 *   /docs.md, /docs/<p>.md   each page as plain Markdown
 *   /docs/llms.txt           outline with links          (--llms)
 *   /docs/llms-full.txt      every page's Markdown        (--llms)
 *
 * `--llms-from public` copies an app's own public/llms.txt and llms-full.txt to
 * /docs/ instead of generating them.
 *
 * Usage, from the docs app folder (content in ./content/docs):
 *   node ../../scripts/fumadocs-static-seo.mjs --name DataFn --origin https://datafn.dev [--llms | --llms-from public]
 * NEXT_PUBLIC_SITE_URL, when set, replaces --origin (deploys set it per host).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Sorts by UTF-16 code units, so the output does not depend on the locale. */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return { data: {}, body: raw };
  const data = {};
  const lines = match[1].split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const field = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(lines[index]);
    if (!field) continue;
    let value = field[2].trim();
    let quoted;
    // A YAML block scalar header: style, optional indentation and chomping indicators, optional comment.
    const block = /^([>|])(?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/.exec(value);
    if (block) {
      // The indented lines that follow are the value.
      const raw = [];
      while (index + 1 < lines.length && (/^\s+\S/.test(lines[index + 1]) || lines[index + 1].trim() === "")) {
        index += 1;
        raw.push(lines[index]);
      }
      // Remove the block's own indentation and keep any deeper, relative indentation.
      const indent = Math.min(...raw.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)[0].length));
      const parts = raw.map((line) => (line.trim() ? line.slice(indent).trimEnd() : ""));
      value = block[1] === ">"
        // Folded: lines join with spaces, blank lines stay paragraph breaks.
        ? parts.join("\n").trim().split(/\n{2,}/).map((paragraph) => paragraph.split("\n").join(" ")).join("\n\n")
        // Literal: keep relative indentation; drop only leading and trailing blank lines.
        : parts.join("\n").replace(/^\n+/, "").trimEnd();
    } else if ((quoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value))) {
      // Single-quoted, optionally followed by a comment: '' is the only escape.
      value = quoted[1].replaceAll("''", "'");
    } else if ((quoted = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(value))) {
      // Double-quoted, optionally followed by a comment: the common backslash escapes.
      const escapes = { n: "\n", t: "\t", '"': '"', "\\": "\\", "/": "/" };
      value = quoted[1].replace(/\\(["\\/nt])/g, (_, char) => escapes[char]);
    } else if (value) {
      // A plain scalar continues on more-indented lines, which fold into one line. A comment
      // (`#` at the start of a line or after a space) ends it.
      const comment = /(?:^|\s)#.*$/;
      let ended = comment.test(value);
      value = value.replace(comment, "").trim();
      while (!ended && index + 1 < lines.length && /^\s+\S/.test(lines[index + 1])) {
        const next = lines[index + 1].trim();
        if (next.startsWith("#")) break;
        index += 1;
        ended = comment.test(next);
        value += ` ${next.replace(comment, "").trim()}`;
      }
    }
    data[field[1]] = value;
  }
  return { data, body: raw.slice(match[0].length) };
}

/** A fence line closes the open fence only with the same character, at least as long, and no info string. */
const closesFence = (line, fence) => {
  const closing = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(closing && closing[1][0] === fence[0] && closing[1].length >= fence.length);
};

/** content/docs/a/index.mdx -> /docs/a ; content/docs/index.mdx -> /docs ; (group) folders are not in the URL. */
export function routeForFile(relPath) {
  const parts = relPath
    .replaceAll("\\", "/")
    .replace(/\.mdx?$/, "")
    .split("/")
    .filter((part) => !/^\(.+\)$/.test(part));
  if (parts.at(-1) === "index") parts.pop();
  return parts.length ? `/docs/${parts.join("/")}` : "/docs";
}

const attribute = (tag, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "";

/**
 * Turns the fumadocs components these sites use into plain Markdown:
 * <Cards>/<Card .../> become a link list, <Tabs>/<Tab value> become a bold
 * label with the tab's content dedented, and <Callout> becomes a blockquote.
 * Lines inside code fences (at any indentation) are left alone.
 */
export function convertComponents(body) {
  const out = [];
  let fence = null;
  let tabIndent = null;
  let inTab = false;
  let inCallout = false;
  for (const raw of body.split(/\r?\n/)) {
    let line = raw;
    if (inTab && tabIndent === null && line.trim()) tabIndent = /^\s*/.exec(line)[0].length;
    if (inTab && tabIndent) line = line.slice(Math.min(tabIndent, /^\s*/.exec(line)[0].length));
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (closesFence(line, fence)) fence = null;
    } else if (!fence) {
      const trimmed = line.trim();
      if (/^<\/?(Cards|Tabs)(\s[^>]*)?>$/.test(trimmed)) continue;
      if (/^<Card\s[^>]*\/>$/.test(trimmed)) {
        const title = attribute(trimmed, "title");
        const href = attribute(trimmed, "href");
        const description = attribute(trimmed, "description");
        out.push(`- ${href ? `[${title}](${href})` : title}${description ? `: ${description}` : ""}`);
        continue;
      }
      if (/^<Tab\s[^>]*>$/.test(trimmed)) {
        out.push(`**${attribute(trimmed, "value")}**`, "");
        inTab = true;
        tabIndent = null;
        continue;
      }
      if (trimmed === "</Tab>") {
        inTab = false;
        tabIndent = null;
        continue;
      }
      if (/^<Callout(\s[^>]*)?>$/.test(trimmed)) {
        inCallout = true;
        continue;
      }
      if (trimmed === "</Callout>") {
        inCallout = false;
        continue;
      }
    }
    out.push(inCallout ? (line ? `> ${line}` : ">") : line);
  }
  return out.join("\n");
}

/** Drops MDX module lines (top-level import/export) outside code fences. */
export function mdxToMarkdown(body) {
  const out = [];
  let fence = null;
  // A module statement continues while its braces, brackets or parentheses are open, or
  // while a line ends in an opener or a comma.
  let depth = 0;
  let inStatement = false;
  // Remove string literals first, so a `//` inside a string is not taken for a comment.
  const code = (line) => line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""').replace(/\/\/.*$/, "");
  const step = (line) => {
    const text = code(line);
    depth += (text.match(/[{[(]/g) ?? []).length - (text.match(/[}\])]/g) ?? []).length;
    return depth > 0 || /[{[(,]\s*$/.test(text);
  };
  // A statement that ended without a semicolon may still take a `from` clause on the next line.
  let awaitingFrom = false;
  const endsOpen = (line) => !/;\s*$/.test(code(line));
  for (const line of convertComponents(body).split(/\r?\n/)) {
    if (inStatement || (awaitingFrom && /^\s*from\s+["']/.test(line))) {
      inStatement = step(line);
      awaitingFrom = !inStatement && endsOpen(line);
      continue;
    }
    awaitingFrom = false;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (closesFence(line, fence)) fence = null;
      out.push(line);
      continue;
    }
    if (!fence && /^(import|export)\s/.test(line)) {
      depth = 0;
      inStatement = step(line);
      awaitingFrom = !inStatement && endsOpen(line);
      continue;
    }
    out.push(line);
  }
  return `${out.join("\n").trim()}\n`;
}

export function pageMarkdown(page) {
  const body = mdxToMarkdown(page.body);
  const head = [];
  if (!/^#\s/.test(body) && page.title) head.push(`# ${page.title}`);
  if (page.description && !body.includes(page.description)) {
    head.push(page.description.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n"));
  }
  return head.length ? `${head.join("\n\n")}\n\n${body}` : body;
}

export function collectPages(contentDir) {
  const pages = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => byCodeUnit(a.name, b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /\.mdx?$/.test(entry.name)) {
        // Every page is listed: these sites publish every content file (no drafts).
        const { data, body } = parseFrontmatter(fs.readFileSync(full, "utf8"));
        const relPath = path.relative(contentDir, full).replaceAll("\\", "/");
        pages.push({
          route: routeForFile(relPath),
          file: relPath,
          title: data.title ?? "",
          description: data.description ?? "",
          body,
        });
      }
    }
  };
  walk(contentDir);
  // Like fumadocs, when `a.mdx` and `a/index.mdx` both exist the folder index is served at /a/index.
  const pageRoutes = new Set(pages.filter((page) => !/(^|\/)index\.mdx?$/.test(page.file)).map((page) => page.route));
  for (const page of pages) {
    if (/(^|\/)index\.mdx?$/.test(page.file) && page.route !== "/docs" && pageRoutes.has(page.route)) page.route += "/index";
  }
  const seen = new Map();
  for (const page of pages) {
    const other = seen.get(page.route);
    if (other) throw new Error(`${other} and ${page.file} both map to ${page.route}`);
    seen.set(page.route, page.file);
  }
  return pages.sort((a, b) => {
    if (a.route === "/docs") return -1;
    if (b.route === "/docs") return 1;
    return byCodeUnit(a.route, b.route);
  });
}

const xmlEscape = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** With trailingSlash (the Cloudflare static export), page URLs end in "/" like the canonicals. */
export function sitemapXml(origin, pages, { trailingSlash = false } = {}) {
  const urls = pages.map((page) => `  <url><loc>${xmlEscape(origin + page.route + (trailingSlash ? "/" : ""))}</loc></url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function llmsTxt(name, origin, pages) {
  const home = pages.find((page) => page.route === "/docs");
  const lines = [`# ${name} docs`, ""];
  if (home?.description) lines.push(`> ${home.description}`, "");
  lines.push("Each page is also available as Markdown: add `.md` to its URL.", "", "## Pages", "");
  for (const page of pages) {
    const summary = page.description ? `: ${page.description}` : "";
    lines.push(`- [${page.title || page.route}](${origin}${page.route}.md)${summary}`);
  }
  return `${lines.join("\n")}\n`;
}

export function llmsFullTxt(name, pages) {
  return `# ${name} docs (full)\n\n${pages.map((page) => pageMarkdown(page).trim()).join("\n\n---\n\n")}\n`;
}

/**
 * @param {{ appDir: string, name: string, origin: string, llms?: "generate" | "public", trailingSlash?: boolean }} options
 * @returns {number} the number of pages written
 */
export function writeStaticSeo({ appDir, name, origin, llms, trailingSlash = false }) {
  const publicDir = path.join(appDir, "public");
  const outDir = path.join(publicDir, "docs");
  const pages = collectPages(path.join(appDir, "content", "docs"));
  const llmsSources = llms === "public" ? ["llms.txt", "llms-full.txt"].map((file) => path.join(publicDir, file)) : [];
  // Check every input before removing the previous output.
  for (const source of llmsSources) {
    if (!fs.existsSync(source)) throw new Error(`--llms-from public: missing ${source}`);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(path.join(publicDir, "docs.md"), { force: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "sitemap.xml"), sitemapXml(origin, pages, { trailingSlash }));
  for (const page of pages) {
    const file = path.join(publicDir, `${page.route.slice(1)}.md`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, pageMarkdown(page));
  }
  if (llms === "generate") {
    fs.writeFileSync(path.join(outDir, "llms.txt"), llmsTxt(name, origin, pages));
    fs.writeFileSync(path.join(outDir, "llms-full.txt"), llmsFullTxt(name, pages));
  } else {
    for (const source of llmsSources) fs.copyFileSync(source, path.join(outDir, path.basename(source)));
  }
  return pages.length;
}

export function parseArgs(argv, env) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index === -1 ? undefined : argv[index + 1];
  };
  const name = value("--name");
  // Like the apps' layouts, a bare host in NEXT_PUBLIC_SITE_URL means https.
  let origin = (env.NEXT_PUBLIC_SITE_URL || value("--origin") || "").replace(/\/+$/, "");
  if (origin && !/^https?:\/\//i.test(origin)) origin = `https://${origin}`;
  const llmsFrom = value("--llms-from");
  if (!name || !/^https?:\/\/[a-z0-9.:-]+$/i.test(origin)) {
    throw new Error("usage: fumadocs-static-seo.mjs --name <Product> --origin https://<host> [--llms | --llms-from public]");
  }
  if (llmsFrom !== undefined && llmsFrom !== "public") throw new Error("--llms-from takes only: public");
  if (llmsFrom && argv.includes("--llms")) throw new Error("use --llms or --llms-from, not both");
  const llms = llmsFrom ? "public" : argv.includes("--llms") ? "generate" : undefined;
  // The Cloudflare static export (CLOUDFLARE_DOCS_DEPLOY=1) uses trailingSlash: true.
  const trailingSlash = env.CLOUDFLARE_DOCS_DEPLOY === "1";
  return { name, origin, llms, trailingSlash };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const options = parseArgs(process.argv.slice(2), process.env);
    const count = writeStaticSeo({ appDir: process.cwd(), ...options });
    console.log(`fumadocs-static-seo: ${count} pages -> public/docs (sitemap, Markdown${options.llms ? ", llms" : ""})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
