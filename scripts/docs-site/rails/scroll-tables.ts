// Puts each table in a page's compiled content inside a labelled, focusable scroll region, so a
// wide table scrolls inside the column on phones and keyboard users (Safari included) can reach
// its clipped columns, with or without JavaScript. @docsfn/svelte 0.0.6 sanitizes table HTML and
// keeps only a wrapper's class, so the region is a component block (RailsTableScroll.svelte) with
// the table as its child, rendered by DocsContent outside the sanitized HTML (DOC-38).

interface Block {
  type: string;
  html?: string;
  text?: string;
}

/** The component name RailsDocsPage registers RailsTableScroll.svelte under. */
export const TABLE_SCROLL_COMPONENT = "RailsTableScroll";

export interface TableScrollBlock {
  type: "component";
  name: typeof TABLE_SCROLL_COMPONENT;
  props: { label: string };
  source: string;
  selfClosing: false;
  children: Block[];
}

/** Wraps each top-level table; its label is the nearest heading before it, else "Table". */
export function wrapTables<T extends { blocks: Block[] }>(compiled: T): T {
  let heading = "";
  let changed = false;
  const blocks = compiled.blocks.map((block): Block | TableScrollBlock => {
    if (block.type === "heading") heading = (block.text ?? "").trim();
    if (block.type !== "table" || typeof block.html !== "string") return block;
    changed = true;
    return {
      type: "component",
      name: TABLE_SCROLL_COMPONENT,
      props: { label: heading ? `${heading} table` : "Table" },
      source: "",
      selfClosing: false,
      children: [block],
    };
  });
  return changed ? ({ ...compiled, blocks } as T) : compiled;
}
