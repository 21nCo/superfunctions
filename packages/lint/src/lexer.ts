/**
 * Splits source into code, strings and comments without parsing it. Text it cannot place, such as an
 * unterminated string or comment, stays code, so a misread adds matches rather than hiding them.
 */

export interface Entry {
  value: string;
  /** Offset in the source. For a string, its first character after the quote. */
  index: number;
  /** Source offsets when decoding changed the length or spelling. Includes the closing quote. */
  offsets?: number[];
}

export interface Lexed {
  /** The source with comments blanked. Offsets and line breaks are those of the source. */
  text: string;
  /** `text` with the contents of strings and regular expressions, and markup outside scripts, blanked too. */
  code: string;
  /** String and template literals in source order. A substitution reads `${}` in the value. */
  strings: Entry[];
  /** The parts of the source that hold script. */
  scripts: Range[];
  comments: Range[];
}
export type Range = readonly [start: number, end: number];

const WORD = /[\w$\u0080-\uffff]/;
const BEFORE_OPERAND = new Set(('as await case default delete do else export extends from import in instanceof new of ' +
  'return throw typeof void yield').split(' '));
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/[a-z]*/y;
const STRING = /"[^"\\\r\n]*(?:\\(?:\r\n|[^])[^"\\\r\n]*)*"|'[^'\\\r\n]*(?:\\(?:\r\n|[^])[^'\\\r\n]*)*'/y;
const COMMENT = /\/\/[^\r\n]*|\/\*[^]*?\*\//y;
const JSX_OPEN = /<([\p{ID_Start}$_][\p{ID_Continue}$.:-]*)?(?=[\s/<>])/uy;
const JSX_CLOSE = /<\/([\p{ID_Start}$_][\p{ID_Continue}$.:-]*)?\s*>/uy;
const JSX_SELF_CLOSE = /\/\s*>/y;
const ARROW_PARAMETERS = /\s*\([^()\r\n]*\)\s*(?::[^<>\r\n=]+)?=>/y;
const SQL = /'[^']*'|"[^"]*"|`[^`]*`|--[^\r\n]*|\/\*[^]*?\*\//g;
const MARKUP = /<!--|<\/?([a-zA-Z][\w.:-]*)(?=[\s/>])(?:=\s*(?:"[^"]*"|'[^']*'|(?!["'\s]))|[^<>=])*>/g;
const UNQUOTED_ATTRIBUTE_END = /\s[^=\s/>]+\s*=\s*[^"'=\s<>`]+\/>$/;
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '\n': '', '\r\n': '' };

function cook(raw: string, start: number, offsets: number[]): string {
  let value = '';
  for (const { 0: text, 1: escape, index } of raw.matchAll(/\\(\r\n|[^])|[^]/g)) {
    const char = escape === undefined ? text : ESCAPES[escape] ?? escape;
    if (char) offsets.push(start + index);
    value += char;
  }
  return value;
}

export function blank(source: string, ranges: Range[]): string {
  let result = '';
  let end = 0;
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    result += source.slice(end, from) + source.slice(from, to).replace(/[^\r\n]/g, ' ');
    end = to;
  }
  return result + source.slice(end);
}

export function lex(source: string, language: 'script' | 'markup' | 'sql', { jsx = false } = {}): Lexed {
  const comments: Range[] = [];
  const literals: Range[] = [];
  const strings: Entry[] = [];
  const scripts: Range[] = [];
  const unterminated = new Set<number>();
  const failedJsx = new Set<number>();
  let lastJsxClose: Map<string, number> | undefined;

  function wordBefore(index: number): string {
    let start = index;
    while (start > 0 && WORD.test(source[start - 1])) start--;
    return source.slice(start, index);
  }

  function beforeTrivia(index: number, start: number): number {
    for (let comment = comments.length - 1; ; comment--) {
      while (index > start && /\s/.test(source[index - 1])) index--;
      if (comment < 0 || comments[comment][1] < index) return index;
      if (comments[comment][1] === index) index = comments[comment][0];
    }
  }

  function startsRegex(slash: number, start: number, controlEnd: number): boolean {
    let index = beforeTrivia(slash, start);
    while (index > start && source[index - 1] === '!') {
      const before = beforeTrivia(index - 1, start);
      if (before - 1 === controlEnd || source[before - 1] === '}' || /[\r\n\u2028\u2029]/.test(source.slice(before, index - 1))) return true;
      index = before;
    }
    if (index <= start) return true;
    const previous = source[index - 1];
    if (WORD.test(previous)) {
      const word = wordBefore(index);
      let before = index - word.length;
      while (before > start && /\s/.test(source[before - 1])) before--;
      return word !== 'from' && word !== 'as' && source[before - 1] !== '.' && BEFORE_OPERAND.has(word);
    }
    if (previous === '>') return source[index - 2] === '=';
    if (previous === '+' || previous === '-') return source[index - 2] !== previous;
    return !')]}</\'"`'.includes(previous);
  }

  /** Where the pattern's match at `index` ends, or -1 when it does not match before `end`. */
  function matchEnd(pattern: RegExp, index: number, end: number): number {
    pattern.lastIndex = index;
    return pattern.test(source) && pattern.lastIndex <= end ? pattern.lastIndex : -1;
  }

  /** The closing backtick, or -1 when there is none. */
  function scanTemplate(open: number, end: number): number {
    let value = '';
    const offsets: number[] = [];
    let chunk = open + 1;
    for (let index = chunk; index < end; index++) {
      const char = source[index];
      if (char === '\\') index++;
      else if (char === '`' || (char === '$' && source[index + 1] === '{')) {
        value += cook(source.slice(chunk, index), chunk, offsets);
        literals.push([chunk, index]);
        if (char === '`') {
          offsets.push(index);
          strings.push({ value, index: open + 1, offsets });
          return index;
        }
        offsets.push(index, index + 1);
        index = scanScript(index + 2, end, true);
        if (index === -1) return -1;
        offsets.push(index);
        value += '${}';
        chunk = index + 1;
      }
    }
    return -1;
  }

  function startsJsx(index: number, start: number): boolean {
    const before = beforeTrivia(index, start);
    if (before <= start) return true;
    const previous = source[before - 1];
    return '=([{,?:;!&|'.includes(previous) || (previous === '+' && source[before - 2] !== '+') ||
      source.slice(before - 2, before) === '=>' ||
      /^(?:return|yield|throw|case|default)$/.test(wordBefore(before));
  }

  function jsxTypeArguments(start: number, end: number): number {
    let depth = 1;
    for (let index = start + 1; index < end; index++) {
      const char = source[index];
      if (char === '"' || char === "'") {
        const close = matchEnd(STRING, index, end);
        if (close === -1) return -1;
        index = close - 1;
      } else if (char === '/') {
        const close = matchEnd(COMMENT, index, end);
        if (close === -1) continue;
        comments.push([index, close]);
        index = close - 1;
      } else if (char === '<') depth++;
      else if (char === '>' && source[index - 1] !== '=' && --depth === 0) return index;
    }
    return -1;
  }

  // Skip rendered JSX text while preserving comments in tags and brace expressions.
  function scanJsx(start: number, end: number): number {
    const elements: string[] = [];
    let index = start;
    do {
      if (source[index] === '{') {
        index = scanScript(index + 1, end, true) + 1;
        if (index === 0) return -1;
      } else if (source.startsWith('</', index)) {
        JSX_CLOSE.lastIndex = index;
        const close = JSX_CLOSE.exec(source);
        if (!close || (close[1] ?? '') !== elements.pop()) return -1;
        index = JSX_CLOSE.lastIndex;
      } else if (source[index] === '<') {
        JSX_OPEN.lastIndex = index;
        const open = JSX_OPEN.exec(source);
        if (!open || (!open[1] && source[index + 1] !== '>')) return -1;
        const name = open[1] ?? '';
        const afterName = JSX_OPEN.lastIndex;
        index = afterName;
        let selfClosing = false;
        for (; index < end && source[index] !== '>'; index++) {
          const char = source[index];
          if (char === '"' || char === "'") {
            // JSX attribute quotes can span lines and do not recognize backslash escapes.
            index = source.indexOf(char, index + 1);
          } else if (char === '{') {
            index = scanScript(index + 1, end, true);
          } else if (char === '<' && index === afterName) {
            index = jsxTypeArguments(index, end);
          } else if (char === '<') return -1;
          else if (char === '/') {
            const close = matchEnd(COMMENT, index, end);
            if (close !== -1) {
              comments.push([index, close]);
              index = close - 1;
            } else selfClosing = matchEnd(JSX_SELF_CLOSE, index, end) !== -1;
          }
          if (index === -1) return -1;
        }
        if (index >= end) return -1;
        if (!selfClosing) {
          if (matchEnd(ARROW_PARAMETERS, index + 1, end) !== -1) return -1;
          // Generic arrows can look like open tags. Avoid repeatedly scanning the
          // rest of the file when there is no possible matching close.
          lastJsxClose ??= new Map(Array.from(source.matchAll(new RegExp(JSX_CLOSE.source, 'gu')),
            close => [close[1] ?? '', close.index]));
          if ((lastJsxClose.get(name) ?? -1) <= index) return -1;
          elements.push(name);
        }
        index++;
      } else index++;
    } while (elements.length && index < end);
    return elements.length ? -1 : index - 1;
  }

  /** Reads script up to `end`, or up to the brace that closes a template substitution (-1 when there is none). */
  function scanScript(start: number, end: number, substitution = false): number {
    const special = jsx ? /[</'"`{}()]/g : /[/'"`{}()]/g;
    const controlHeads: boolean[] = [];
    let controlEnd = -1;
    let depth = 0;
    for (let index = start; ; index++) {
      special.lastIndex = index;
      index = special.exec(source)?.index ?? end;
      if (index >= end) return substitution ? -1 : end;
      const char = source[index];
      if (char === '<') {
        if (failedJsx.has(index) || !startsJsx(index, start)) continue;
        const sizes = [comments.length, literals.length, strings.length];
        const close = scanJsx(index, end);
        if (close === -1) {
          failedJsx.add(index);
          [comments.length, literals.length, strings.length] = sizes;
        } else index = close;
      } else if (char === '{') depth++;
      else if (char === '}') {
        if (depth-- === 0 && substitution) return index;
      } else if (char === '(') {
        const before = beforeTrivia(index, start);
        const word = wordBefore(before);
        const prior = beforeTrivia(before - word.length, start);
        controlHeads.push(source[prior - 1] !== '.' && (/^(?:if|while|for|with)$/.test(word) ||
          (word === 'await' && wordBefore(prior) === 'for')));
      } else if (char === ')') {
        if (controlHeads.pop()) controlEnd = index;
      } else if (char === '`') {
        if (unterminated.has(index)) continue;
        const sizes = [comments.length, literals.length, strings.length];
        const close = scanTemplate(index, end);
        if (close === -1) {
          unterminated.add(index);
          [comments.length, literals.length, strings.length] = sizes;
        } else index = close;
      } else if (char !== '/') {
        // An apostrophe inside a word is JSX text, such as "don't".
        const word = wordBefore(index);
        const close = word === '' || BEFORE_OPERAND.has(word) ? matchEnd(STRING, index, end) : -1;
        if (close === -1) continue;
        const raw = source.slice(index + 1, close - 1);
        const offsets = raw.includes('\\') ? [] as number[] : undefined;
        const value = offsets ? cook(raw, index + 1, offsets) : raw;
        offsets?.push(close - 1);
        strings.push({ value, index: index + 1, offsets });
        literals.push([index + 1, close - 1]);
        index = close - 1;
      } else {
        // The JSX-aware scan already skips URLs in rendered text.
        const isComment = '/*'.includes(source[index + 1]) && (jsx || !source.startsWith('://', index - 1));
        const close = isComment && source[index + 1] === '/' ? Math.min(end, matchEnd(COMMENT, index, source.length)) :
          isComment || startsRegex(index, start, controlEnd) ? matchEnd(isComment ? COMMENT : REGEX, index, end) : -1;
        if (close === -1) continue;
        (isComment ? comments : literals).push([index, close]);
        index = close - 1;
      }
    }
  }

  function addScript(start: number, end: number): number {
    scripts.push([start, end]);
    return scanScript(start, end);
  }

  function scanMarkup(): void {
    let end = 0;
    const frontmatter = /^\s*---[ \t]*\r?\n([^]*?)^---/m.exec(source);
    if (frontmatter?.index === 0) {
      const close = frontmatter[0].length - 3;
      end = addScript(close - frontmatter[1].length, close);
    }
    for (;;) {
      MARKUP.lastIndex = end;
      const open = MARKUP.exec(source);
      if (!open) return;
      end = MARKUP.lastIndex;
      if (open[0] === '<!--') {
        const close = source.indexOf('-->', end);
        if (close !== -1) comments.push([open.index, end = close + 3]);
      } else if (['script', 'style', 'textarea'].includes(open[1]) && !open[0].startsWith('</') &&
          (!open[0].endsWith('/>') || UNQUOTED_ATTRIBUTE_END.test(open[0]))) {
        const script = open[1] === 'script';
        const length = source.slice(end).search(script ? /<\/script/i : new RegExp(`</${open[1]}(?=[\\s>])`, 'i'));
        const close = length === -1 ? source.length : end + length;
        end = script ? addScript(end, close) : close;
      }
    }
  }

  function scanSql(): void {
    for (const { 0: token, index } of source.matchAll(SQL)) {
      if (token[0] === '-' || token[0] === '/') comments.push([index, index + token.length]);
      else if (token[0] === "'") literals.push([index + 1, index + token.length - 1]);
    }
  }

  if (language === 'sql') scanSql();
  else if (language === 'script') addScript(0, source.length);
  else scanMarkup();

  const text = blank(source, comments);
  let code = blank(text, literals);
  if (language === 'markup') {
    const edges = [0, ...scripts.flat(), source.length];
    code = blank(code, edges.flatMap((edge, index): Range[] => index % 2 ? [] : [[edge, edges[index + 1]]]));
  }
  return { text, code, strings: strings.sort((a, b) => a.index - b.index), scripts, comments };
}
