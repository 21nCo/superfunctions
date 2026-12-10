#!/usr/bin/env node
// Fails a docs build when user-facing docs carry maintainer or internal text: release gates,
// repository verification commands, internal product names, Linear issue keys, the private
// next repository or the old repository name. Run it on a site's content directory:
//
//   node scripts/docs-site/internal-terms.mjs <content-dir> [...]
//
// Each rule names what it catches and what to write instead, so a failing build says how to fix
// the page. Code that documents a term on purpose (this file and its test) is not scanned.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ISSUE_PREFIXES = [
  "AF", "API", "AUTH", "BILL", "BOT", "CAT", "CLI", "DATA", "DEV", "DOC", "EXT", "FILE", "FLOW", "HOST",
  "ICON", "LANG", "LOG", "MAIL", "MCP", "MD", "MEM", "PLUG", "PROBE", "REV", "SEARCH", "SEC", "SEND", "SF",
  "SFNS", "UIF", "WATCH",
];

/** @type {{ id: string, pattern: RegExp, hint: string }[]} */
export const INTERNAL_TERMS = [
  { id: "release-gate", pattern: /\bnpm run gate:[a-z0-9:-]+|\bgate:[a-z0-9-]+-release\b|\brelease[- ]gates?\b/i, hint: "release gates are for maintainers; say what users can rely on instead" },
  { id: "verify-script", pattern: /\bnpm run verify:[a-z0-9:-]+/i, hint: "repository verification commands belong in the repo README" },
  { id: "turbo", pattern: /\bturbo run\b/i, hint: "monorepo build commands belong in the repo README" },
  { id: "workspace-flag", pattern: /--workspaces?\b|\bnpm\b[^\n\x60]*\s-w\s/, hint: "monorepo workspace commands belong in the repo README" },
  { id: "repo-prefix", pattern: /\bnpm\b[^\n`]*--prefix[= ]+[\"']?(?:\.{1,2}\/)*(?:[a-z]+fn|packages)\//, hint: "commands run inside the repository belong in the repo README" },
  { id: "keep-aligned", pattern: /keep (?:the )?source and site copies aligned/i, hint: "maintainer note; remove it" },
  { id: "source-aligned", pattern: /\bsource-aligned\b/i, hint: "say what the page covers" },
  { id: "origin-dev", pattern: /\borigin\/dev\b/, hint: "document the published version, not a branch" },
  { id: "dev-branch", pattern: /\bon the dev branch\b|\bthe dev branch\b/i, hint: "document the published version, not a branch" },
  { id: "release-lane", pattern: /\brelease lanes?\b|\bstable lane\b/i, hint: "maintainer process; describe stability for users" },
  { id: "clean-room", pattern: /\bclean-room\b/i, hint: "internal framing; remove it" },
  { id: "fail-closed", pattern: /\b(?:remains?|stays?) fail-closed (?:for now\b|until then\b|(?:until|pending) (?:(?:the|a|its) )?(?:next )?(?:release|publication)\b|until [^.\n]* is (?:released|published|shipped)\b)/i, hint: "internal release wording; say what is supported" },
  { id: "super-console", pattern: /\bSuper ?Console\b/i, hint: "internal product; remove it or say what the package does" },
  { id: "internal-product", pattern: /\b(?:Nucleus|Nucleum|Memotron|Pointron|ContentFn)\b/, hint: "internal product name; use a neutral example" },
  { id: "next-repo", pattern: /super-functions\.next|\bnext snapshot\b|\bthe next (?:repository|repo)\b/i, hint: "private repository; remove the reference" },
  { id: "old-repo", pattern: /21nCo\/super-functions(?![\w-]|\.next\b)/i, hint: "the repository is 21nCo/superfunctions" },
  { id: "old-domain", pattern: /\b[a-z]+fn\.21n\.co\b/i, hint: "use the product's own domain, for example datafn.dev" },
  { id: "linear", pattern: /linear\.app\/21n/i, hint: "private issue tracker; link a public issue or describe the limit" },
  { id: "issue-key", pattern: new RegExp(`\\b(?:${ISSUE_PREFIXES.join("|")})-\\d+\\b`), hint: "private issue key; describe the limit instead" },
  { id: "unpublished-candidate", pattern: /\bunpublished candidate\b/i, hint: "document the published release" },
  { id: "phase", pattern: /\bPhase [0-9]+\b/, hint: "internal project phase; say what ships in which version" },
];

/**
 * Sites whose docs still carry internal text. Each one comes off this list in the change that cleans
 * it; internal-terms.test.mjs fails when a listed site is already clean, and the deploy check skips listed sites, so the list only shrinks.
 */
export const PENDING_SITES = new Set([
  "apifn", "authfn", "billfn", "botfn", "clifn", "datafn", "devfn", "extfn", "filefn", "hostfn", "iconfn",
  "mcpfn", "mdfn", "memoryfn", "reviewfn", "searchfn", "secfn", "sendfn",
]);

const MARKDOWN = /\.(?:md|mdx)$/;

/** Files under a content directory that the check reads. */
async function* markdownFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* markdownFiles(path);
    else if (MARKDOWN.test(entry.name) || entry.name === "meta.json") yield path;
  }
}

/**
 * Every internal term in `text`, one finding per rule and line.
 * @param {string} text
 * @returns {{ line: number, id: string, match: string, hint: string }[]}
 */
export function findInternalTerms(text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  const prose = proseLines(lines);
  for (let index = 0; index < lines.length; index++) {
    // A Markdown soft line break renders as a space, so a phrase in prose may run onto the next
    // line. A prose line is read with the next prose line joined on, and a match counts on the line
    // where it starts. Fenced code is read line by line: each line there is its own command.
    const line = lines[index].trimEnd();
    const next = prose[index] && prose[index + 1] ? lines[index + 1].trim() : "";
    const joined = next ? `${line} ${next}` : line;
    for (const rule of INTERNAL_TERMS) {
      const match = firstMatchFrom(rule.pattern, joined, line.length);
      if (match !== undefined) findings.push({ line: index + 1, id: rule.id, match, hint: rule.hint });
    }
  }
  return findings;
}

/**
 * For each line, whether it is prose: outside fenced code blocks, not a fence line itself, and not
 * indented four or more spaces (an indented code block, or a list item's nested block). Fences may
 * be indented, since a fence inside a list item sits under the item's text.
 */
function proseLines(lines) {
  const prose = [];
  let fence = "";
  for (const line of lines) {
    if (fence) {
      // CommonMark: a closing fence is the same character, at least as long, and nothing after it.
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = "";
      prose.push(false);
      continue;
    }
    // An opening backtick fence's info string can't contain a backtick, so "```x``` y" is inline code.
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1];
      prose.push(false);
    } else {
      prose.push(!/^(?: {4}|\t)/.test(line));
    }
  }
  return prose;
}

/** The first match of `pattern` in `text` that starts before `limit`, or undefined. */
function firstMatchFrom(pattern, text, limit) {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (const match of text.matchAll(global)) {
    if (match.index >= limit) return undefined;
    return match[0];
  }
  return undefined;
}

/**
 * Scan content directories; returns the findings with their file paths.
 * @param {string[]} dirs
 */
export async function scanInternalTerms(dirs) {
  const results = [];
  for (const dir of dirs) {
    for await (const file of markdownFiles(dir)) {
      const text = await readFile(file, "utf8");
      for (const finding of findInternalTerms(text)) results.push({ file, ...finding });
    }
  }
  return results;
}

/** Throws with a readable list when any content directory carries internal terms. */
export async function assertNoInternalTerms(dirs, { cwd = process.cwd() } = {}) {
  const findings = await scanInternalTerms(dirs);
  if (findings.length === 0) return;
  const lines = findings.map((f) => `  ${relative(cwd, f.file)}:${f.line} [${f.id}] "${f.match}": ${f.hint}`);
  throw new Error(`Docs carry internal or maintainer text (${findings.length}):\n${lines.join("\n")}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  let dirs = process.argv.slice(2);
  // --site <name> checks one product's docs, skipping a site that is still on PENDING_SITES.
  if (dirs[0] === "--site") {
    const site = dirs[1] ?? "";
    if (!/^[a-z0-9-]+$/.test(site)) {
      console.error("usage: internal-terms.mjs --site <product>");
      process.exit(2);
    }
    if (PENDING_SITES.has(site)) {
      console.log(`${site}: not checked yet (listed in PENDING_SITES)`);
      process.exit(0);
    }
    const dir = join(fileURLToPath(new URL("../..", import.meta.url)), site, "docs", "content");
    if (!existsSync(dir)) {
      console.error(`${site}: no docs content at ${dir}`);
      process.exit(2);
    }
    dirs = [dir];
  }
  if (dirs.length === 0) {
    console.error("usage: internal-terms.mjs <content-dir> [...] | --site <product>");
    process.exit(2);
  }
  try {
    await assertNoInternalTerms(dirs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
