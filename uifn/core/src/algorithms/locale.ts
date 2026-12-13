export interface LocaleMatcher {
  readonly locale: string;
  normalize(value: string): string;
  equals(left: string, right: string): boolean;
  startsWith(value: string, query: string): boolean;
  includes(value: string, query: string): boolean;
  compare(left: string, right: string): number;
}

// A base character with the combining marks that follow it (a lone leading mark is its own cluster).
// NFKD moves accents into marks, so slicing by code points would let `é` take two slots while `e` takes one.
const MARK_CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;
const TRAILING_MARKS = /(?<=\P{M})\p{M}+$/u;

export function createLocaleMatcher(locale = 'en'): LocaleMatcher {
  const collator = new Intl.Collator(locale, { usage: 'search', sensitivity: 'base', numeric: true });
  const normalize = (value: string) => value.normalize('NFKD').toLocaleLowerCase(locale);
  const clusters = (value: string) => normalize(value).match(MARK_CLUSTER) ?? [];
  // Compares the query with the value's clusters from `start`, as many as the query has. The last
  // cluster is also tried without its marks, so a prefix typed before a mark still matches (`क` in `कि`).
  const matchesAt = (value: readonly string[], start: number, query: readonly string[], joinedQuery: string) => {
    const slice = value.slice(start, start + query.length);
    const joined = slice.join('');
    if (collator.compare(joined, joinedQuery) === 0) return true;
    const last = slice[slice.length - 1] ?? '';
    const bare = last.replace(TRAILING_MARKS, '');
    return bare !== last && collator.compare(joined.slice(0, joined.length - last.length) + bare, joinedQuery) === 0;
  };
  return Object.freeze({
    locale,
    normalize,
    equals: (left: string, right: string) => collator.compare(normalize(left), normalize(right)) === 0,
    startsWith(value: string, query: string) {
      const normalizedQuery = clusters(query);
      if (normalizedQuery.length === 0) return true;
      const normalizedValue = clusters(value);
      if (normalizedValue.length < normalizedQuery.length) return false;
      return matchesAt(normalizedValue, 0, normalizedQuery, normalizedQuery.join(''));
    },
    includes(value: string, query: string) {
      const normalizedQuery = clusters(query);
      if (normalizedQuery.length === 0) return true;
      const normalizedValue = clusters(value);
      const joinedQuery = normalizedQuery.join('');
      for (let index = 0; index <= normalizedValue.length - normalizedQuery.length; index += 1) {
        if (matchesAt(normalizedValue, index, normalizedQuery, joinedQuery)) return true;
      }
      return false;
    },
    compare: (left: string, right: string) => collator.compare(left, right),
  });
}

export function formatUIFnValueText(value: number, options: Intl.NumberFormatOptions = {}, locale = 'en'): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
