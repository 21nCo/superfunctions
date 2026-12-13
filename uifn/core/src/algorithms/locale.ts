export interface LocaleMatcher {
  readonly locale: string;
  normalize(value: string): string;
  equals(left: string, right: string): boolean;
  startsWith(value: string, query: string): boolean;
  includes(value: string, query: string): boolean;
  compare(left: string, right: string): number;
}

// A base character with the combining marks that follow it (a lone leading mark is its own cluster).
const MARK_CLUSTER = /\P{M}\p{M}*|\p{M}+/gu;
const HAS_MARK = /\p{M}/u;

export function createLocaleMatcher(locale = 'en'): LocaleMatcher {
  const collator = new Intl.Collator(locale, { usage: 'search', sensitivity: 'base', numeric: true });
  const normalize = (value: string) => value.normalize('NFKD').toLocaleLowerCase(locale);
  const same = (value: readonly string[], start: number, query: readonly string[], joinedQuery: string) =>
    collator.compare(value.slice(start, start + query.length).join(''), joinedQuery) === 0;
  const startsWithUnits = (value: readonly string[], query: readonly string[]) => same(value, 0, query, query.join(''));
  const includesUnits = (value: readonly string[], query: readonly string[]) => {
    const joinedQuery = query.join('');
    for (let index = 0; index <= value.length - query.length; index += 1) {
      if (same(value, index, query, joinedQuery)) return true;
    }
    return false;
  };
  // Compares code-point slices (a prefix typed partway through a syllable, such as `कि` in `हिंदी`, still
  // matches), then, when either side has combining marks, slices of whole characters with their marks.
  // NFKD turns an accent into a mark, so `é` is two code points but one character: the second pass lets
  // `reg` match `Réglages`, which a code-point slice of the query's length cannot.
  const match = (value: string, query: string, test: (value: readonly string[], query: readonly string[]) => boolean) => {
    const normalizedValue = normalize(value);
    const normalizedQuery = normalize(query);
    if (normalizedQuery.length === 0) return true;
    if (test(Array.from(normalizedValue), Array.from(normalizedQuery))) return true;
    if (!HAS_MARK.test(normalizedValue) && !HAS_MARK.test(normalizedQuery)) return false;
    return test(normalizedValue.match(MARK_CLUSTER) ?? [], normalizedQuery.match(MARK_CLUSTER) ?? []);
  };
  return Object.freeze({
    locale,
    normalize,
    equals: (left: string, right: string) => collator.compare(normalize(left), normalize(right)) === 0,
    startsWith: (value: string, query: string) => match(value, query, startsWithUnits),
    includes: (value: string, query: string) => match(value, query, includesUnits),
    compare: (left: string, right: string) => collator.compare(left, right),
  });
}

export function formatUIFnValueText(value: number, options: Intl.NumberFormatOptions = {}, locale = 'en'): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
