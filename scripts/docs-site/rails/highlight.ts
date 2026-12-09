// Syntax highlighting for code blocks, on the server, until DocsFn highlights them itself.
// @docsfn/svelte renders a code block as plain text (<pre data-docsfn-code><code>), with no
// tokens to colour. This turns each code block (including those inside tabs and components)
// into pre-rendered Shiki HTML with both a light and a dark colour per token; rails.css picks
// the one that matches the page theme. The block becomes a raw-HTML block ("list" renders
// its html as is), so DocsContent outputs the highlighted markup unchanged.
import { createHighlighter, type BundledLanguage, type Highlighter } from "shiki";

interface Block {
  type: string;
  code?: string;
  lang?: string;
  html?: string;
  tabs?: Array<{ nodes?: Block[] }>;
  children?: Block[];
}

const THEMES = { light: "github-light", dark: "github-dark" } as const;

const LANGS: BundledLanguage[] = [
  "ts", "tsx", "js", "jsx", "json", "jsonc", "bash", "shell", "yaml", "toml", "python", "swift",
  "kotlin", "go", "rust", "sql", "diff", "html", "css", "svelte", "vue", "graphql", "http",
  "dotenv", "ini", "xml", "markdown", "mdx", "dockerfile", "nginx", "php", "ruby", "java", "c",
  "cpp", "csharp",
];

const ALIASES: Record<string, string> = {
  typescript: "ts", javascript: "js", sh: "bash", zsh: "bash", console: "bash", shellscript: "bash",
  py: "python", yml: "yaml", env: "dotenv", md: "markdown", rs: "rust", rb: "ruby", kt: "kotlin",
};

let highlighter: Promise<Highlighter> | undefined;
const getHighlighter = () => (highlighter ??= createHighlighter({ themes: Object.values(THEMES), langs: LANGS }));

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** The Shiki language for a fence's info string, or null when Shiki has no grammar for it. */
export function resolveLang(lang: string | undefined, loaded: readonly string[]): string | null {
  const id = (lang ?? "").trim().toLowerCase();
  if (!id) return null;
  const resolved = ALIASES[id] ?? id;
  return loaded.includes(resolved) ? resolved : null;
}

function render(hl: Highlighter, block: Block): Block {
  const code = (block.code ?? "").replace(/\n$/, "");
  const lang = resolveLang(block.lang, hl.getLoadedLanguages());
  const langAttr = block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : "";
  if (!lang) {
    return { type: "list", html: `<pre data-docsfn-code="true" class="rails-code"><code${langAttr}>${escapeHtml(code)}</code></pre>` };
  }
  const html = hl.codeToHtml(code, { lang, themes: THEMES, defaultColor: false });
  // Shiki's own <pre> carries its theme colours as CSS variables; keep the DocsFn code
  // attributes so the existing code-block styles (spacing, background, border) still apply.
  const pre = html
    .replace(/^<pre class="shiki([^"]*)"/, '<pre data-docsfn-code="true" class="rails-code shiki$1"')
    .replace(/ tabindex="0"/, "")
    .replace(/<code>/, `<code${langAttr}>`);
  return { type: "list", html: pre };
}

function walk(hl: Highlighter, blocks: Block[]): { blocks: Block[]; changed: boolean } {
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

/** Highlights every code block in a page's compiled content. */
export async function highlightCode<T extends { blocks: Block[] }>(compiled: T): Promise<T> {
  const result = walk(await getHighlighter(), compiled.blocks);
  return result.changed ? { ...compiled, blocks: result.blocks } : compiled;
}
