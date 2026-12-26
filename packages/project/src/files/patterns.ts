type Segment = RegExp | '**';

export interface PatternCursor {
  segments: readonly Segment[];
  literalPrefix: readonly string[];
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
  const literalPrefix: string[] = [];
  for (const part of pattern.split('/').filter(Boolean)) {
    if (literalPrefix.length === segments.length && !/[*?]/.test(part)) literalPrefix.push(part);
    if (part === '**') {
      if (segments.at(-1) !== '**') segments.push('**');
      continue;
    }
    const body = part.replace(/\*+|\?|[.{}()[\]\\^$+|]/g, text => {
      if (text.startsWith('*')) return '.*';
      return text === '?' ? '.' : `\\${text}`;
    });
    const hidden = !dot && !part.startsWith('.') ? '(?!\\.)' : '';
    segments.push(new RegExp(`^${hidden}${body}$`, flags));
  }
  return { segments, literalPrefix, followLeadingGlobstar, index: 0 };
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
    const { segments, index, literalPrefix, followLeadingGlobstar } = cursor;
    const segment = segments[index];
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
      const after = segments[index + 1];
      if (after && after !== '**' && after.test(name)) next.push({ ...cursor, index: index + 2 });
    } else if (segment?.test(name)) {
      const literal = literalPrefix[index];
      if (!dot && literal !== undefined && literal !== name && !literalSpellings?.has(literal)) continue;
      next.push({ ...cursor, index: index + 1 });
    }
  }
  return next;
}

export function matchesFile({ segments, index }: PatternCursor): boolean {
  return index === segments.length;
}
