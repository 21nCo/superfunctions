type Segment = RegExp | '**';

export interface PatternCursor {
  segments: readonly Segment[];
  literals: readonly (string | undefined)[];
  followLeadingGlobstar: boolean;
  index: number;
}

export function* expandBraces(pattern: string): Generator<string> {
  const alternatives = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!alternatives) {
    yield pattern;
    return;
  }
  for (const value of alternatives[1].split(',')) {
    yield* expandBraces(pattern.slice(0, alternatives.index) + value + pattern.slice(alternatives.index + alternatives[0].length));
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
