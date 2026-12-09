// Anchor targets for content tabs. Some recipe sections became tabs (for example "## Python"
// became a "Python" tab), so saved links such as #python lost their target. This puts an empty
// anchor with each tab's label slug just before its tab group, so the browser and SvelteKit
// scroll to the group (on load, links and history) exactly as they would to a heading, and
// tab-keys.ts only has to select the tab. A slug a heading on the page already uses is skipped.
import { tabSlug } from "./tab-keys";

interface Block {
  type: string;
  slug?: string;
  html?: string;
  items?: unknown[];
  tabs?: Array<{ label?: unknown; value?: unknown; nodes?: Block[] }>;
  children?: Block[];
}

function collectSlugs(blocks: Block[], taken: Set<string>): void {
  for (const block of blocks) {
    if (block.type === "heading" && typeof block.slug === "string") taken.add(block.slug);
    if (Array.isArray(block.children)) collectSlugs(block.children, taken);
    if (Array.isArray(block.tabs)) for (const tab of block.tabs) if (Array.isArray(tab.nodes)) collectSlugs(tab.nodes, taken);
  }
}

function labels(block: Block): string[] {
  const fromTabs = (block.tabs ?? []).map((tab) => (typeof tab.label === "string" ? tab.label : typeof tab.value === "string" ? tab.value : ""));
  const fromItems = (block.items ?? []).filter((item): item is string => typeof item === "string");
  return fromTabs.some(Boolean) ? fromTabs : fromItems;
}

function walk(blocks: Block[], taken: Set<string>): { blocks: Block[]; changed: boolean } {
  let changed = false;
  const out: Block[] = [];
  for (const block of blocks) {
    let next = block;
    if (Array.isArray(block.children) && block.children.length > 0) {
      const inner = walk(block.children, taken);
      if (inner.changed) { next = { ...next, children: inner.blocks }; changed = true; }
    }
    if (block.type === "tabs" && Array.isArray(block.tabs)) {
      // The group claims its own label slugs before any group nested in its panels.
      for (const label of labels(block)) {
        const slug = tabSlug(label);
        if (!slug || taken.has(slug)) continue;
        taken.add(slug);
        out.push({ type: "list", html: `<span id="${slug}" class="rails-tab-anchor" data-rails-tab-anchor></span>` });
        changed = true;
      }
      let tabsChanged = false;
      const tabs = block.tabs.map((tab) => {
        if (!Array.isArray(tab.nodes)) return tab;
        const inner = walk(tab.nodes, taken);
        tabsChanged ||= inner.changed;
        return inner.changed ? { ...tab, nodes: inner.blocks } : tab;
      });
      if (tabsChanged) { next = { ...next, tabs }; changed = true; }
    }
    out.push(next);
  }
  return { blocks: out, changed };
}

/** Adds an anchor per content tab label (when no heading uses that slug) before each tab group. */
export function addTabAnchors<T extends { blocks: Block[] }>(compiled: T): T {
  const taken = new Set<string>();
  collectSlugs(compiled.blocks, taken);
  const result = walk(compiled.blocks, taken);
  return result.changed ? { ...compiled, blocks: result.blocks } : compiled;
}
