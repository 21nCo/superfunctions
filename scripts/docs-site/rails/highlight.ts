// Syntax highlighting for code blocks, on the server, until DocsFn highlights them itself (DOC-23).
// @docsfn/svelte renders a code block as plain text (<pre data-docsfn-code><code>), with no
// tokens to colour. This turns each code block (including those inside tabs and components)
// into pre-rendered Shiki HTML with both a light and a dark colour per token; rails.css picks
// the one that matches the page theme. The block becomes a raw-HTML block ("list" renders
// its html as is), so DocsContent outputs the highlighted markup unchanged.
//
// Rails docs pages render per request inside a Cloudflare Worker, which refuses to compile
// WebAssembly from bytes at run time. So this uses Shiki's core with the JavaScript regex
// engine (no WASM) and imports only the grammars the docs use, which also keeps the Worker
// bundle small. Any failure falls back to escaped plain text: highlighting never takes a
// page down.
import { createHighlighterCore, type HighlighterCore, type LanguageInput } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import githubDark from "shiki/dist/themes/github-dark.mjs";
import githubLight from "shiki/dist/themes/github-light.mjs";
import css from "shiki/dist/langs/css.mjs";
import diff from "shiki/dist/langs/diff.mjs";
import docker from "shiki/dist/langs/docker.mjs";
import dotenv from "shiki/dist/langs/dotenv.mjs";
import html from "shiki/dist/langs/html.mjs";
import http from "shiki/dist/langs/http.mjs";
import javascript from "shiki/dist/langs/javascript.mjs";
import json from "shiki/dist/langs/json.mjs";
import jsonc from "shiki/dist/langs/jsonc.mjs";
import jsx from "shiki/dist/langs/jsx.mjs";
import markdown from "shiki/dist/langs/markdown.mjs";
import nginx from "shiki/dist/langs/nginx.mjs";
import python from "shiki/dist/langs/python.mjs";
import shellscript from "shiki/dist/langs/shellscript.mjs";
import sql from "shiki/dist/langs/sql.mjs";
import svelte from "shiki/dist/langs/svelte.mjs";
import swift from "shiki/dist/langs/swift.mjs";
import toml from "shiki/dist/langs/toml.mjs";
import tsx from "shiki/dist/langs/tsx.mjs";
import typescript from "shiki/dist/langs/typescript.mjs";
import yaml from "shiki/dist/langs/yaml.mjs";

interface Block {
  type: string;
  code?: string;
  lang?: string;
  html?: string;
  tabs?: Array<{ nodes?: Block[] }>;
  children?: Block[];
}

const THEMES = { light: "github-light", dark: "github-dark" } as const;

const LANGS: LanguageInput[] = [
  css, diff, docker, dotenv, html, http, javascript, json, jsonc, jsx, markdown, nginx, python,
  shellscript, sql, svelte, swift, toml, tsx, typescript, yaml,
];

// Fence names the grammars don't list as aliases themselves.
const ALIASES: Record<string, string> = { console: "shellscript", env: "dotenv", js: "javascript" };

let highlighter: Promise<HighlighterCore> | undefined;
function getHighlighter(): Promise<HighlighterCore> {
  highlighter ??= createHighlighterCore({
    themes: [githubLight, githubDark],
    langs: LANGS,
    engine: createJavaScriptRegexEngine({ forgiving: true }),
  }).catch((error) => {
    highlighter = undefined; // try again on the next page instead of failing every page
    throw error;
  });
  return highlighter;
}

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The Shiki language for a fence's info string, or null when there is no grammar for it. */
export function resolveLang(lang: string | undefined, loaded: readonly string[]): string | null {
  const id = (lang ?? "").trim().toLowerCase();
  if (!id) return null;
  const resolved = ALIASES[id] ?? id;
  return loaded.includes(resolved) ? resolved : null;
}

function plain(block: Block, code: string): Block {
  const langAttr = block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : "";
  return { type: "list", html: `<pre data-docsfn-code="true" class="rails-code"><code${langAttr}>${escapeHtml(code)}</code></pre>` };
}

function render(hl: HighlighterCore | null, block: Block): Block {
  const code = (block.code ?? "").replace(/\n$/, "");
  const lang = hl ? resolveLang(block.lang, hl.getLoadedLanguages()) : null;
  if (!hl || !lang) return plain(block, code);
  try {
    const langAttr = ` data-lang="${escapeHtml(block.lang ?? lang)}"`;
    const html = hl.codeToHtml(code, { lang, themes: THEMES, defaultColor: false });
    // Shiki's own <pre> carries its theme colours as CSS variables; keep the DocsFn code
    // attributes so the existing code-block styles (spacing, background, border) still apply.
    const pre = html
      .replace(/^<pre class="shiki([^"]*)"/, '<pre data-docsfn-code="true" class="rails-code shiki$1"')
      .replace(/ tabindex="0"/, "")
      .replace(/<code>/, () => `<code${langAttr}>`);
    return { type: "list", html: pre };
  } catch {
    return plain(block, code);
  }
}

function hasCode(blocks: Block[]): boolean {
  return blocks.some((block) =>
    (block.type === "code" && typeof block.code === "string")
    || (Array.isArray(block.tabs) && block.tabs.some((tab) => Array.isArray(tab.nodes) && hasCode(tab.nodes)))
    || (Array.isArray(block.children) && hasCode(block.children)));
}

function walk(hl: HighlighterCore | null, blocks: Block[]): { blocks: Block[]; changed: boolean } {
  let changed = false;
  const out = blocks.map((block) => {
    if (block.type === "code" && typeof block.code === "string") {
      changed = true;
      return render(hl, block);
    }
    if (block.type === "tabs" && Array.isArray(block.tabs)) {
      let tabsChanged = false;
      const tabs = block.tabs.map((tab) => {
        if (!Array.isArray(tab.nodes)) return tab;
        const result = walk(hl, tab.nodes);
        tabsChanged ||= result.changed;
        return result.changed ? { ...tab, nodes: result.blocks } : tab;
      });
      if (!tabsChanged) return block;
      changed = true;
      return { ...block, tabs };
    }
    if (Array.isArray(block.children) && block.children.length > 0) {
      const result = walk(hl, block.children);
      if (!result.changed) return block;
      changed = true;
      return { ...block, children: result.blocks };
    }
    return block;
  });
  return { blocks: out, changed };
}

/** Highlights every code block in a page's compiled content; pages without code are untouched. */
export async function highlightCode<T extends { blocks: Block[] }>(compiled: T): Promise<T> {
  if (!hasCode(compiled.blocks)) return compiled;
  let hl: HighlighterCore | null = null;
  try {
    hl = await getHighlighter();
  } catch (error) {
    console.error("Code highlighting is unavailable; rendering code as plain text.", error);
  }
  const result = walk(hl, compiled.blocks);
  return result.changed ? { ...compiled, blocks: result.blocks } : compiled;
}
