import { redactSensitiveText, type DocsManifest, type DocsSearchArtifact } from "@docsfn/core";

export function withSearchIdentifiers(artifact: DocsSearchArtifact, manifest: DocsManifest): DocsSearchArtifact {
  const documents = artifact.documents.map((document) => {
    const page = manifest.pages[document.id];
    if (!page) return document;
    const body = redactSensitiveText(page.body);
    const identifiers = Array.from(body.matchAll(/`((?:[A-Za-z][A-Za-z0-9_]*\.)*[A-Za-z][A-Za-z0-9_]*)(?:\([^`\r\n]*\))?`/g), ([, word]) => word.toLowerCase())
      .flatMap((word) => [word, word.split(".").at(-1)!]);
    return { ...document, tags: [...new Set([...document.tags, ...identifiers])] };
  });
  const result = { ...artifact, documents };
  return { ...result, bytes: new TextEncoder().encode(JSON.stringify(result)).byteLength };
}
