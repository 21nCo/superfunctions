import { getDefaultDocsSearchEngineAdapter, type DocsSearchEngineAdapter } from "@docsfn/core/search-adapter";

const questionWords = new Set([
  "about", "can", "could", "did", "do", "does", "how", "i", "me", "my", "our", "should", "tell", "us", "use", "we", "what", "when", "where", "which", "who", "why", "would", "you", "your",
]);

function endOfCall(query: string, start: number) {
  if (query[start] !== "(") return;
  let depth = 0;
  // Skip quoted arguments and comments while looking for the closing parenthesis.
  for (const { 0: token, index } of query.slice(start).matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*.*?\*\/|\/\/[^\r\n]*|[()]/gs)) {
    if (token === "(") depth += 1;
    if (token === ")" && --depth === 0) return start + index + 1;
  }
}

function splitQuery(query: string, idsByIdentifier: Map<string, Set<string>>) {
  const identifiers = new Set<string>();
  let prose = "";
  let cursor = 0;
  for (const { 0: name, index } of query.matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\b/gi)) {
    if (index < cursor) continue;
    const end = index + name.length;
    const identifier = name.toLowerCase();
    const known = idsByIdentifier.has(identifier);
    const callStart = known ? query.length - query.slice(end).trimStart().length : end;
    const callEnd = endOfCall(query, callStart);
    const keepWhole = known && (callEnd !== undefined || /[_.]|[a-z][A-Z]/.test(name));
    if (!keepWhole && callEnd === undefined) continue;
    if (keepWhole) identifiers.add(identifier);
    const before = query.slice(cursor, index);
    prose += `${callEnd === undefined ? before : before.replace(/\b(?:(?:await|new|return)\s+)+$/, "")} ${keepWhole ? "" : name} `;
    cursor = callEnd ?? end;
  }
  return { prose: prose + query.slice(cursor), identifiers };
}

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
    const idsByIdentifier = new Map<string, Set<string>>();
    for (const { id, tags } of documents.values()) {
      for (const identifier of tags) {
        const bareName = identifier.slice(identifier.lastIndexOf(".") + 1);
        for (const name of new Set([identifier, bareName])) {
          const ids = idsByIdentifier.get(name) ?? new Set<string>();
          ids.add(id);
          idsByIdentifier.set(name, ids);
        }
      }
    }

    return {
      async query({ query, scope }) {
        const { prose, identifiers } = splitQuery(query, idsByIdentifier);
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
          (identifiers.has(term) && /[_.]/.test(term) ? [] : search(term))
            .filter(({ docId }) => inScope(docId))
            .map(({ docId, score }) => [String(docId), score]),
        ));
        const ranked = new Map((identifiers.size ? [] : search(words.join(" ")))
          .filter(({ docId }) => indexed.every((hits) => hits.has(String(docId))))
          .map(({ docId, score }) => [String(docId), score]));
        const rankedPhrase = ranked.size > 0 && terms.length > 1;

        // Include code names alongside prose for identifier searches, and fill gaps in other queries.
        if (!rankedPhrase) {
          for (const [index, hits] of indexed.entries()) {
            for (const id of idsByIdentifier.get(terms[index]) ?? []) {
              if (!hits.has(id) && inScope(id)) hits.set(id, 1);
            }
          }
        }
        // Promote a bare name or explicit identifier, while retaining prose relevance for phrases.
        const preciseTerms = terms.length === 1 ? terms : [...identifiers];
        const bareName = terms.length === 1 && !identifiers.size ? terms[0] : undefined;
        const promoteTitles = bareName !== undefined && Array.from(idsByIdentifier.get(bareName) ?? [])
          .some((id) => inScope(id) && documents.get(id)!.tags.includes(bareName));
        let scores = rankedPhrase ? [...ranked] : intersectMatches(indexed).map(([id, score]) => {
          const { tags, title } = documents.get(id)!;
          const exactNames = preciseTerms.filter((term) => identifiers.has(term)
            ? idsByIdentifier.get(term)?.has(id)
            : tags.includes(term) || (promoteTitles && pipeline.run("title", title).some(({ value }) => value === term))).length;
          const lexical = ranked.get(id);
          // Keep the lexical order within each tier of exact name matches.
          const relevance = lexical ?? score;
          return [id, exactNames + (Number(lexical !== undefined) + relevance / (1 + relevance)) / 2] as const;
        });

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
