type Segment = RegExp | '**';

export interface PatternCursor {
  segments: readonly Segment[];
  literals: readonly (string | undefined)[];
  followLeadingGlobstar: boolean;
  index: number;
}

/** Find the first innermost brace group with a comma, in one pass over the pattern. */
function findAlternatives(pattern: string): { start: number; end: number } | undefined {
  let start = -1;
  let comma = false;
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === '{') {
      start = index;
      comma = false;
    } else if (character === ',') {
      comma = true;
    } else if (character === '}') {
      if (start !== -1 && comma) return { start, end: index };
      start = -1;
    }
  }
  return undefined;
}

export function* expandBraces(pattern: string): Generator<string> {
  const alternatives = findAlternatives(pattern);
  if (!alternatives) {
    yield pattern;
    return;
  }
  const { start, end } = alternatives;
  for (const value of pattern.slice(start + 1, end).split(',')) {
    yield* expandBraces(pattern.slice(0, start) + value + pattern.slice(end + 1));
  }
}

export function compilePattern(pattern: string, dot: boolean, followLeadingGlobstar = false): PatternCursor {
  // As in the previous glob matcher, ? consumes one UTF-16 code unit.
  const flags = process.platform === 'darwin' || process.platform === 'win32' ? 'is' : 's';
  const segments: Segment[] = [];
  const literals: (string | undefined)[] = [];
  for (const part of pattern.split('/').filter(Boolean)) {
    if (part === '**') {
      if (segments.at(-1) !== '**') {
        segments.push('**');
        literals.push(undefined);
      }
      continue;
    }
    literals.push(/[*?]/.test(part) ? undefined : part);
    const body = part.replace(/\*+|\?|[.{}()[\]\\^$+|]/g, text => {
      if (text.startsWith('*')) return '.*';
      return text === '?' ? '.' : `\\${text}`;
    });
    const hidden = !dot && !part.startsWith('.') ? '(?!\\.)' : '';
    segments.push(new RegExp(`^${hidden}${body}$`, flags));
  }
  return { segments, literals, followLeadingGlobstar, index: 0 };
}

export function advancePatterns(
  patterns: readonly PatternCursor[],
  name: string,
  { dot = false, symlink = false, literalSpellings }: {
    dot?: boolean;
    symlink?: boolean;
    literalSpellings?: ReadonlySet<string>;
  } = {},
): PatternCursor[] {
  const next: PatternCursor[] = [];
  for (const cursor of patterns) {
    const { segments, index, literals, followLeadingGlobstar } = cursor;
    const segment = segments[index];
    if (name === '..') {
      // Like glob, only a literal .. matches a parent directory, so wildcard
      // exclusions do not apply outside the working directory.
      if (literals[index] === '..') next.push({ ...cursor, index: index + 1 });
      continue;
    }
    if (segment === '**') {
      if (dot || !name.startsWith('.')) {
        if (index === segments.length - 1) next.push({ ...cursor, index: index + 1 });
        if (!symlink) next.push(cursor);
        // Like glob, a non-leading globstar can consume a symlink, then
        // the rest of the pattern matches inside it without that globstar.
        else if ((index > 0 || followLeadingGlobstar) && index < segments.length - 1) {
          next.push({ ...cursor, index: index + 1 });
        }
      }
      // Globstar tests its next segment against the directory entry. A
      // literal run visited by itself is resolved as a filesystem path.
      const after = segments[index + 1];
      if (after && after !== '**' && after.test(name)) next.push({ ...cursor, index: index + 2 });
    } else {
      const literal = literals[index];
      const matches = !dot && literal !== undefined
        ? literal === name || literalSpellings?.has(literal)
        : segment?.test(name);
      if (!matches) continue;
      next.push({ ...cursor, index: index + 1 });
    }
  }
  return next;
}

export function matchesFile({ segments, index }: PatternCursor): boolean {
  return index === segments.length;
}
