type Segment = RegExp | '**';

export interface PatternCursor {
  segments: readonly Segment[];
  index: number;
}

function* expandBraces(pattern: string): Generator<string> {
  const alternatives = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!alternatives) {
    yield pattern;
    return;
  }
  for (const value of alternatives[1].split(',')) {
    yield* expandBraces(pattern.slice(0, alternatives.index) + value + pattern.slice(alternatives.index + alternatives[0].length));
  }
}

export function compilePatterns(patterns: readonly string[], dot: boolean): PatternCursor[] {
  return patterns.flatMap(pattern => [...expandBraces(pattern)].map(expanded => {
    const segments: Segment[] = [];
    for (const part of expanded.split('/').filter(Boolean)) {
      if (part === '**') {
        if (segments.at(-1) !== '**') segments.push('**');
        continue;
      }
      const body = part.replace(/\*+|\?|[.{}()[\]\\^$+|]/g, text => {
        if (text.startsWith('*')) return '.*';
        return text === '?' ? '.' : `\\${text}`;
      });
      const hidden = !dot && !part.startsWith('.') ? '(?!\\.)' : '';
      const nocase = /[*?]/.test(part) && (process.platform === 'darwin' || process.platform === 'win32');
      segments.push(new RegExp(`^${hidden}${body}$`, nocase ? 'isu' : 'su'));
    }
    return { segments, index: 0 };
  }));
}

export function advancePatterns(
  patterns: readonly PatternCursor[],
  name: string,
  { dot = false, symlink = false } = {},
): PatternCursor[] {
  const next: PatternCursor[] = [];
  for (const { segments, index } of patterns) {
    const segment = segments[index];
    if (segment === '**') {
      if (dot || !name.startsWith('.')) {
        if (index === segments.length - 1) next.push({ segments, index: index + 1 });
        if (!symlink) next.push({ segments, index });
        // Like glob, a non-leading globstar can consume a symlink, then
        // the rest of the pattern matches inside it without that globstar.
        else if (index > 0 && index < segments.length - 1) next.push({ segments, index: index + 1 });
      }
      const after = segments[index + 1];
      if (after && after !== '**' && after.test(name)) next.push({ segments, index: index + 2 });
    } else if (segment?.test(name)) {
      next.push({ segments, index: index + 1 });
    }
  }
  return next;
}

export function matchesFile({ segments, index }: PatternCursor): boolean {
  return index === segments.length;
}
