import { redactSensitiveText, type DocsManifest, type DocsSearchArtifact } from "@docsfn/core";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";
import { callSignature, endOfCall } from "../search-call.ts";
import type { SectionedDocument } from "../search-sections.ts";
import { searchSections } from "./search-lines.ts";

function* callNames(name: string, args?: string) {
  const full = name.toLowerCase();
  yield full;
  if (full.includes(".")) yield full.slice(full.lastIndexOf(".") + 1);
  const signature = args && callSignature(full, args);
  if (signature) yield signature;
}

function* codeIdentifiers(node: Nodes): Generator<string> {
  if (node.type === "inlineCode") {
    const match = /^((?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Za-z][A-Za-z0-9_]*)(\([^\r\n]*\))?$/.exec(node.value);
    if (match?.[2]) yield* callNames(match[1], match[2]);
    else if (match) yield match[1].toLowerCase();
  } else if (node.type === "code") {
    for (const { 1: name, index } of node.value.matchAll(/\b((?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Za-z][A-Za-z0-9_]*)\(/g)) {
      const start = index + name.length;
      const end = endOfCall(node.value, start);
      yield* callNames(name, end === undefined ? undefined : node.value.slice(start, end));
    }
  } else if ("children" in node) {
    for (const child of node.children) yield* codeIdentifiers(child);
  }
}

/** Adds what DocsFn's index leaves out: the names in code, and each section with its lines. */
export function withSearchIdentifiers(artifact: DocsSearchArtifact, manifest: DocsManifest): DocsSearchArtifact {
  const documents = artifact.documents.map((document): SectionedDocument => {
    const page = manifest.pages[document.id];
    if (!page) return document;
    const root = fromMarkdown(redactSensitiveText(page.body));
    return {
      ...document,
      tags: [...new Set([...document.tags, ...codeIdentifiers(root)])],
      sections: searchSections(root, page.headings),
    };
  });
  const result = { ...artifact, documents };
  return { ...result, bytes: new TextEncoder().encode(JSON.stringify(result)).byteLength };
}
