import { redactSensitiveText, type DocsManifest, type DocsSearchArtifact } from "@docsfn/core";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

function* codeIdentifiers(node: Nodes): Generator<string> {
  if (node.type === "inlineCode") {
    const match = /^((?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Za-z][A-Za-z0-9_]*)(?:\([^\r\n]*\))?$/.exec(node.value);
    if (match) yield match[1].toLowerCase();
  } else if (node.type === "code") {
    for (const [, name] of node.value.matchAll(/\b((?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Za-z][A-Za-z0-9_]*)\(/g)) {
      yield name.toLowerCase();
    }
  } else if ("children" in node) {
    for (const child of node.children) yield* codeIdentifiers(child);
  }
}

export function withSearchIdentifiers(artifact: DocsSearchArtifact, manifest: DocsManifest): DocsSearchArtifact {
  const documents = artifact.documents.map((document) => {
    const page = manifest.pages[document.id];
    if (!page) return document;
    const body = redactSensitiveText(page.body);
    const identifiers = codeIdentifiers(fromMarkdown(body));
    return { ...document, tags: [...new Set([...document.tags, ...identifiers])] };
  });
  const result = { ...artifact, documents };
  return { ...result, bytes: new TextEncoder().encode(JSON.stringify(result)).byteLength };
}
