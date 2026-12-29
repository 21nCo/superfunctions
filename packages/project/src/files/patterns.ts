type Segment = RegExp | '**';

export interface PatternCursor {
  segments: readonly Segment[];
  literals: readonly (string | undefined)[];
  followLeadingGlobstar: boolean;
  index: number;
}

const MAX_EXPANSIONS = 10_000;

/**
 * Expand comma-separated brace groups in written order, in one pass over the
 * pattern. Equal results are kept once, so repeated groups cannot multiply.
 */
export function expandBraces(pattern: string): string[] {
  const join = (heads: readonly string[], tails: readonly string[]): string[] => {
    if (heads.length === 1 && tails.length === 1) return [heads[0] + tails[0]];
    const joined = new Set<string>();
    for (const head of heads) {
      for (const tail of tails) {
        joined.add(head + tail);
        if (joined.size > MAX_EXPANSIONS) {
          throw new Error(`Glob pattern expands to more than ${MAX_EXPANSIONS} paths. Use fewer brace groups: ${pattern}`);
        }
      }
    }
    return [...joined];
  };

  // Each open group holds its finished alternatives and the text before it.
  const open: { before: string[]; alternatives: string[][] }[] = [];
  let current = [''];
  for (const token of pattern.split(/([{},])/)) {
    const group = open.at(-1);
    if (token === '{') {
      open.push({ before: current, alternatives: [] });
      current = [''];
    } else if (token === ',' && group) {
      group.alternatives.push(current);
      current = [''];
    } else if (token === '}' && group) {
      open.pop();
      // A group without a comma stays literal.
      const values = group.alternatives.length > 0
        ? [...new Set([...group.alternatives, current].flat())]
        : join(join(['{'], current), ['}']);
      current = join(group.before, values);
    } else if (token !== '') {
      current = join(current, [token]);
    }
  }
  // The braces and commas of unclosed groups are literal.
  for (let group = open.pop(); group; group = open.pop()) {
    let text = join(group.before, ['{']);
    for (const alternative of group.alternatives) text = join(join(text, alternative), [',']);
    current = join(text, current);
  }
  return current;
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
