// Wraps each table in a page's compiled content in a labelled, focusable scroll region,
// on the server, so a wide table scrolls inside the column on phones and keyboard users
// (Safari included) can reach its clipped columns, with or without JavaScript.

interface Block {
  type: string;
  html?: string;
  text?: string;
}

const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The table's label: the nearest heading before it, else "Table". */
export function wrapTables<T extends { blocks: Block[] }>(compiled: T): T {
  let heading = "";
  let changed = false;
  const blocks = compiled.blocks.map((block) => {
    if (block.type === "heading") heading = (block.text ?? "").trim();
    if (block.type !== "table" || typeof block.html !== "string") return block;
    changed = true;
    const label = escapeAttribute(heading ? `${heading} table` : "Table");
    return { ...block, html: `<div class="rails-table-scroll" tabindex="0" role="region" aria-label="${label}">${block.html}</div>` };
  });
  return changed ? { ...compiled, blocks } : compiled;
}
