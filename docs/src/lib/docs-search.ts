import { getDefaultDocsSearchEngineAdapter, type DocsSearchEngineAdapter } from "@docsfn/core/search-adapter";

const questionWords = new Set([
  "about", "can", "could", "did", "do", "does", "how", "i", "me", "my", "our", "should", "tell", "us", "use", "we", "what", "when", "where", "which", "who", "why", "would", "you", "your",
]);

function intersectMatches(exact: Map<string, number>[], candidates = exact) {
  return Array.from(candidates[0].keys()).flatMap((id) => {
    let score = 0;
    let exactCount = 0;
    for (const [index, matches] of candidates.entries()) {
      const match = matches.get(id);
      if (match === undefined) return [];
      score += match;
      if (exact[index].has(id)) exactCount += 1;
    }
    // Break ties by relevance while preferring pages that need fewer corrections.
    return [[id, exactCount + score / (1 + score)] as const];
  });
}

export const docsSearchAdapter: DocsSearchEngineAdapter = {
  ...getDefaultDocsSearchEngineAdapter(),
  async createRuntime({ artifact, documents }) {
    const [{ InMemorySearchFn }, { PipelineEngine }] = await Promise.all([
      import("@searchfn/client"), import("@searchfn/core"),
    ]);
    const pipeline = new PipelineEngine();
    const engine = new InMemorySearchFn({ fields: artifact.fields });
    engine.importSnapshot(artifact.snapshot as Parameters<typeof engine.importSnapshot>[0]);

    const search = (query: string, fuzzy?: number) =>
      engine.searchDetailed(query, { limit: documents.size, fuzzy });
    const idsByIdentifier = new Map<string, string[]>();
    for (const { id, tags } of documents.values()) {
      for (const identifier of tags) {
        const ids = idsByIdentifier.get(identifier) ?? [];
        ids.push(id);
        idsByIdentifier.set(identifier, ids);
      }
    }

    return {
      async query({ query, scope }) {
        const identifiers = new Set<string>();
        // Keep known syntax such as app.createServer() and snake_case names whole.
        const prose = query.replace(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\b(?:\(\))?/gi, (word) => {
          if (!/[_.()]|[a-z][A-Z]/.test(word)) return word;
          const identifier = word.replace(/\(\)$/, "").toLowerCase();
          if (!idsByIdentifier.has(identifier)) return word;
          identifiers.add(identifier);
          return " ";
        });
        const topic = prose.replace(/^\s*how (?:does|do) (.+?) work[?\s]*$/i, "$1");
        const tokens = pipeline.run("body", topic).map(({ value }) => value);
        const significant = tokens.filter((term) => !questionWords.has(term));
        const words = significant.length || identifiers.size ? significant : tokens;
        const terms = [...new Set([...words, ...identifiers])];
        if (!terms.length) return [];

        const inScope = (docId: string | number) => {
          const document = documents.get(String(docId));
          return document && (scope === "all" || document.scope === scope);
        };
        const indexed = terms.map((term) => new Map(
          (identifiers.has(term) ? [] : search(term))
            .filter(({ docId }) => inScope(docId))
            .map(({ docId, score }) => [String(docId), score]),
        ));
        const ranked = identifiers.size ? [] : search(words.join(" "))
          .filter(({ docId }) => indexed.every((hits) => hits.has(String(docId))));
        let scores = ranked.map(({ docId, score }) => [String(docId), score] as const);

        if (!scores.length) {
          // DocsFn strips code spans before indexing. Use exact identifiers to fill those gaps.
          for (const [index, hits] of indexed.entries()) {
            for (const id of idsByIdentifier.get(terms[index]) ?? []) {
              if (!hits.has(id) && inScope(id)) hits.set(id, 1);
            }
          }
          scores = intersectMatches(indexed);
          if (!scores.length) {
            // A term can have exact matches elsewhere but still need a correction
            // on the page that matches the rest of the query.
            const candidates = indexed.map((hits, index) => {
              const term = terms[index];
              if (term.length < 4 || identifiers.has(term)) return hits;
              const expanded = new Map(hits);
              for (const { docId, score } of search(term, 1)) {
                const id = String(docId);
                if (!expanded.has(id) && inScope(id)) expanded.set(id, score);
              }
              return expanded;
            });
            scores = intersectMatches(indexed, candidates);
          }
        }

        return scores.flatMap(([docId, score]) => {
          const document = documents.get(docId);
          if (!document?.title || !document.path) return [];
          const { id, path, title, summary, kind, scope } = document;
          return [{ id, path, title, summary, kind, scope, score }];
        });
      },
    };
  },
};
