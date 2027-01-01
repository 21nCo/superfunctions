import type { DocsManifest } from "@docsfn/core";
import type { Nodes, Root } from "mdast";
import type { SearchSection } from "../search-sections.ts";

function text(node: Nodes): string {
  if (node.type === "break") return "\n";
  if (node.type === "html") return "";
  if ("value" in node) return node.value;
  return "children" in node ? node.children.map(text).join("") : "";
}

const tidy = (line: string) => line.replace(/\s+/g, " ").trim();

// The parser has no table extension, so a table arrives as a paragraph of "| a | b |" rows.
function* proseLines(node: Nodes): Generator<string> {
  if (node.type === "paragraph") {
    const value = text(node);
    if (!/^\s*\|/.test(value)) {
      yield tidy(value);
      return;
    }
    for (const row of value.split("\n")) {
      if (/^[\s|:-]*$/.test(row)) continue;
      yield tidy(row.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").replace(/(?<!\\)\|/g, " · ").replaceAll("\\|", "|"));
    }
  } else if ("children" in node) {
    for (const child of node.children) yield* proseLines(child);
  }
}

function* codeLines(node: Nodes): Generator<string> {
  // A Mermaid block is drawn as a diagram; its source is not on the page.
  if (node.type === "code" && node.lang !== "mermaid") yield* node.value.split("\n").map(tidy);
  else if ("children" in node) for (const child of node.children) yield* codeLines(child);
}

/** A page's text by section, with the heading slugs DocsFn renders. */
export function searchSections(root: Root, headings: DocsManifest["pages"][string]["headings"]): SearchSection[] {
  const sections: { slug: string; title: string; prose: string[]; code: string[] }[] = [{ slug: "", title: "", prose: [], code: [] }];
  let next = 0;
  for (const node of root.children) {
    if (node.type === "heading") {
      const title = tidy(text(node));
      const index = headings.findIndex((heading, at) => at >= next && tidy(heading.text) === title);
      // Without a slug of its own, the text stays with the section before it.
      if (index >= 0) {
        next = index + 1;
        sections.push({ slug: headings[index].slug, title, prose: [], code: [] });
        continue;
      }
    }
    const section = sections[sections.length - 1];
    section.prose.push(...[...proseLines(node)].filter(Boolean));
    section.code.push(...[...codeLines(node)].filter(Boolean));
  }
  return sections.map(({ slug, title, prose, code }) => ({ slug, title, lines: [...prose, ...code], code: prose.length }));
}
