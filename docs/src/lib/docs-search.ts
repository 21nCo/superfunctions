import { getDefaultDocsSearchEngineAdapter, type DocsSearchEngineAdapter } from "@docsfn/core/search-adapter";
import { callSignature, endOfCall } from "./search-call.ts";
import { findPlace, typoFinder, wordFinder, type SearchTerm, type SectionedDocument } from "./search-sections.ts";

const questionWords = new Set([
  "about", "can", "could", "did", "do", "does", "how", "i", "me", "my", "our", "should", "tell", "us", "use", "we", "what", "when", "where", "which", "who", "why", "would", "you", "your",
]);

function splitQuery(query: string, idsByIdentifier: Map<string, Set<string>>) {
  const identifiers = new Set<string>();
  const signatures = new Set<string>();
  let prose = "";
  let cursor = 0;
  for (const { 0: name, index } of query.matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*\b/gi)) {
    if (index < cursor) continue;
    const end = index + name.length;
    const identifier = name.toLowerCase();
    const known = idsByIdentifier.has(identifier);
    const allowsCallSpace = known && /[_.]|^[a-z][a-z0-9]*[A-Z]/.test(name);
    const callStart = allowsCallSpace ? query.length - query.slice(end).trimStart().length : end;
    const callEnd = endOfCall(query, callStart);
    const keepWhole = known && (callEnd !== undefined || /[_.]|[a-z][A-Z]/.test(name));
    if (!keepWhole && callEnd === undefined) continue;
    if (keepWhole) {
      identifiers.add(identifier);
      const signature = callEnd === undefined ? undefined : callSignature(identifier, query.slice(callStart, callEnd));
      if (signature) signatures.add(signature);
    }
    const before = query.slice(cursor, index).replace(/\b(?:(?:await|new|return)\s+)+$/, "");
    prose += `${before} ${keepWhole ? "" : name} `;
    cursor = callEnd ?? end;
  }
  return { prose: prose + query.slice(cursor), identifiers, signatures };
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

/** Where on the page the query matches, as ranked by the search above it. */
function placeInDocument({ title, summary, sections = [] }: SectionedDocument, words: string[], identifiers: Set<string>, signatures: Set<string>) {
  // The description stands above the first heading, with the page's opening text.
  const place = sections.map((section) => section.slug ? section : {
    ...section, title: "", lines: [...section.lines.slice(0, section.code), summary, ...section.lines.slice(section.code)], code: section.code + 1,
  });
  const texts = place.flatMap((section) => [section.title, ...section.lines]);
  const terms = words.map((word): SearchTerm => {
    const isName = identifiers.has(word);
    const exact = wordFinder(word, { isName });
    // The index also finds the start of a longer word and, when nothing else fits, a small typo.
    const finders = isName ? [exact] : [exact, wordFinder(word, { isPrefix: true }), ...(word.length < 4 ? [] : [typoFinder(word)])];
    const find = finders.find((finder) => [title, ...texts].some((text) => finder(text) >= 0)) ?? exact;
    return { find, inTitle: find(title) >= 0 };
  });
  for (const signature of signatures) {
    const name = wordFinder(signature.slice(0, signature.indexOf("(")), { isName: true });
    const call = signature.toLowerCase();
    terms.push({ find: (text) => text.replace(/\s+/g, "").toLowerCase().includes(call) ? name(text) : -1, inTitle: false });
  }
  return findPlace(place, terms);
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
        const bareName = identifier.includes("(") ? identifier : identifier.slice(identifier.lastIndexOf(".") + 1);
        for (const name of new Set([identifier, bareName])) {
          const ids = idsByIdentifier.get(name) ?? new Set<string>();
          ids.add(id);
          idsByIdentifier.set(name, ids);
        }
      }
    }

    return {
      async query({ query, scope, limit }) {
        const { prose, identifiers, signatures } = splitQuery(query, idsByIdentifier);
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
        // A page can match some words in prose and others in code.
        for (const [index, hits] of indexed.entries()) {
          for (const id of idsByIdentifier.get(terms[index]) ?? []) {
            if (!hits.has(id) && inScope(id)) hits.set(id, 1);
          }
        }
        const identifierTerms = [...identifiers];
        const matchesIdentifiers = (id: string) =>
          identifierTerms.every((term) => idsByIdentifier.get(term)?.has(id));
        let matches = intersectMatches(indexed);
        if (!matches.length || (identifiers.size && !matches.some(([id]) => matchesIdentifiers(id)))) {
          // An exact prose hit can still miss the page that documents the name.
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
          const corrected = intersectMatches(indexed, candidates);
          if (matches.length) {
            const exactIds = new Set(matches.map(([id]) => id));
            matches.push(...corrected.filter(([id]) => !exactIds.has(id) && matchesIdentifiers(id)));
          } else {
            matches = corrected;
          }
        }

        // Promote a bare name or explicit identifier, while retaining prose relevance for phrases.
        const singleTerm = terms.length === 1 ? terms[0] : undefined;
        // A bare search for these ordinary words should not be led by Error or console.log examples.
        const ordinaryBuiltinName = !identifiers.size && (singleTerm === "error" || singleTerm === "log");
        const preciseTerms = singleTerm !== undefined && !ordinaryBuiltinName ? terms : identifierTerms;
        const preciseCalls = [...signatures];
        const promoteTitles = singleTerm !== undefined && !ordinaryBuiltinName && Array.from(idsByIdentifier.get(singleTerm) ?? [])
          .some((id) => inScope(id) && documents.get(id)!.tags.includes(singleTerm));
        const scores = matches.map(([id, score]) => {
          const { tags, title } = documents.get(id)!;
          const exactNames = preciseTerms.filter((term) => identifiers.has(term)
            ? idsByIdentifier.get(term)?.has(id)
            : tags.includes(term)).length;
          const exactCalls = preciseCalls.filter((signature) => idsByIdentifier.get(signature)?.has(id)).length;
          const titleMatch = promoteTitles && pipeline.run("title", title).some(({ value }) => value === singleTerm);
          const exactTitle = singleTerm !== undefined && title.toLowerCase() === singleTerm;
          const lexical = ranked.get(id);
          // An exact title leads partial matches. Use lexical relevance within each tier.
          const relevance = lexical ?? score;
          return [id, exactNames + exactCalls + Number(titleMatch) + 2 * Number(exactTitle)
            + (Number(lexical !== undefined) + relevance / (1 + relevance)) / 2] as const;
        });

        // Only the results that can be shown need their place on the page.
        const shown = scores.map(([, score]) => score).sort((left, right) => right - left)[limit - 1] ?? 0;
        return scores.flatMap(([docId, score]) => {
          const document = documents.get(docId);
          if (!document?.title || !document.path) return [];
          const { id, path, title, summary, kind, scope } = document;
          const place = score >= shown ? placeInDocument(document, terms, identifiers, signatures) : {};
          return [{ id, path, title, summary, kind, scope, score, ...place }];
        });
      },
    };
  },
};
