import type { DocsSearchDocument } from "@docsfn/core/search";

/** The text under one heading; the text before a page's first heading has no slug and no title. */
export interface SearchSection {
  slug: string;
  title: string;
  /** One entry per paragraph, list item, table row or line of code. */
  lines: string[];
  /** Where the lines of code begin in `lines`; they follow the prose. */
  code: number;
}

export type SectionedDocument = DocsSearchDocument & { sections?: SearchSection[] };

export interface SearchPlace {
  section?: { slug: string; title: string };
  line?: string;
}

/** A word of the query: `find` returns where it stands in a text, or -1. */
export interface SearchTerm {
  find(text: string): number;
  /** Whether the page's title already has the word, so that it says little about the section. */
  inTitle: boolean;
}

const leadLength = 24;
const excerptLength = 160;

/** Starts a long line shortly before the match, so the match shows on a phone too. */
function excerpt(line: string, at: number) {
  let start = 0;
  if (at > leadLength) {
    const space = line.indexOf(" ", at - leadLength);
    start = space >= 0 && space < at ? space + 1 : at;
  }
  const end = Math.min(line.length, start + excerptLength);
  return `${start ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Finds a word as the index splits text, or a name from code, which may hold "_" and ".". */
export function wordFinder(word: string, { isName = false, isPrefix = false } = {}) {
  const part = isName ? "[\\p{L}\\p{N}_]" : "[\\p{L}\\p{N}]";
  const pattern = new RegExp(`(?<!${part})${escape(word)}${isPrefix ? "" : `(?!${part})`}`, "iu");
  return (text: string) => text.search(pattern);
}

function withinOneEdit(left: string, right: string) {
  if (Math.abs(left.length - right.length) > 1) return false;
  let start = 0;
  while (start < left.length && left[start] === right[start]) start += 1;
  const rest = (word: string, skip: boolean) => word.slice(start + Number(skip));
  return rest(left, left.length >= right.length) === rest(right, right.length >= left.length);
}

/** Finds a word, or the start of one, that is one letter away, as the search's own correction does. */
export function typoFinder(word: string) {
  return (text: string) => {
    for (const { 0: token, index } of text.matchAll(/[\p{L}\p{N}]+/gu)) {
      const found = token.toLowerCase();
      if ([0, -1, 1].some((extra) => withinOneEdit(found.slice(0, word.length + extra), word))) return index;
    }
    return -1;
  };
}

/** The section and line of a page that match most of the query, preferring an explanation to code. */
export function findPlace(sections: SearchSection[], terms: SearchTerm[]): SearchPlace {
  const weigh = (text: string) => {
    let weight = 0;
    let first = -1;
    for (const term of terms) {
      const at = term.find(text);
      if (at < 0) continue;
      weight += term.inTitle ? 1 : 2;
      if (first < 0 || at < first) first = at;
    }
    return { weight, first };
  };

  let best: { place: SearchPlace; score: number[] } | undefined;
  for (const { slug, title, lines, code } of sections) {
    const heading = weigh(title).weight;
    let line = { text: lines[0], at: 0, score: [0, 0] };
    const covered = new Set(terms.filter((term) => term.find(title) >= 0));
    for (const [index, text] of lines.entries()) {
      const { weight, first } = weigh(text);
      if (!weight) continue;
      for (const term of terms) if (term.find(text) >= 0) covered.add(term);
      // An import names a thing without saying anything about it.
      const kind = index < code ? 2 : /^(?:import|from|export \{)\b/.test(text) ? 0 : 1;
      if (weight > line.score[0] || (weight === line.score[0] && kind > line.score[1])) {
        line = { text, at: first, score: [weight, kind] };
      }
    }
    if (!covered.size) continue;
    const coverage = [...covered].reduce((sum, term) => sum + (term.inTitle ? 1 : 2), 0);
    const score = [coverage, heading, ...line.score];
    const difference = best ? score.map((value, index) => value - best!.score[index]).find(Boolean) ?? 0 : 1;
    if (difference <= 0) continue;
    best = {
      score,
      place: {
        ...(slug ? { section: { slug, title } } : {}),
        ...(line.text ? { line: excerpt(line.text, line.at) } : {}),
      },
    };
  }
  return best?.place ?? {};
}
