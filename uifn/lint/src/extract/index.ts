import { lex, type Entry, type LexOptions, type Range, type SourceAttribute } from '@superfunctions/lint';
import { tokenize } from '../tokenize';
import { cssSites, maskExpressions, variables, type StyleSite } from './css';
import { scriptSites, vueClassExpression } from './script';

export type { StyleDeclaration, StyleSite, StyleVariable } from './css';

const DEFAULT_HELPERS = ['cn', 'clsx', 'classnames', 'cva', 'tv', 'twMerge'];
const SCRIPT = /^(?:[jt]sx?|[cm]js)$/;
const JSX = /^(?:tsx|[cm]?jsx?)$/;
const STYLED_MARKUP = /^(?:svelte|vue|astro|html)$/;

export interface ExtractOptions {
  /** Replaces the default set of class helper names. */
  classHelpers?: readonly string[];
}

/** Position of entry.index in the original source (one-based, in UTF-16 code units). */
export type Located<T extends Entry> = T & { line: number; column: number };

/** Finds class strings, inline style declarations, and UIfn CSS variable references. */
export function extract(filePath: string, source: string, { classHelpers = DEFAULT_HELPERS }: ExtractOptions = {}) {
  const classes: Entry[] = [];
  const styles: StyleSite[] = [];
  const helpers = new Set(classHelpers);
  const extension = /\.([a-z]+)$/i.exec(filePath)?.[1].toLowerCase() ?? '';
  if (extension === 'css') addCss(source, 0);
  else if (SCRIPT.test(extension) || STYLED_MARKUP.test(extension)) {
    const markup = STYLED_MARKUP.test(extension);
    const sites = markup ? extension as LexOptions['sites'] : JSX.test(extension) ? 'jsx' : undefined;
    const lexed = lex(source, markup ? 'markup' : 'script', { sites });
    const scripts = scriptSites(lexed);
    for (const entry of scripts.helperClasses(helpers)) classes.push(entry);
    for (const attribute of lexed.attributes) addAttribute(attribute, scripts);
    for (const [start, end] of lexed.styles) addCss(source.slice(start, end), start);
  }

  for (const entry of classes) {
    if (!entry.value.includes('--uifn-')) continue;
    for (const { value, offset, valueOffset } of tokenize(entry.value)) {
      if (value === undefined || valueOffset === undefined) continue;
      const start = offset + valueOffset;
      for (const reference of variables({
        value, index: entry.index + start, offsets: entry.offsets?.slice(start, start + value.length + 1),
      })) styles.push(reference);
    }
  }
  return locate(source, classes, styles);

  function addCss(text: string, index: number, inline = false, expressions?: Range[], offsets?: number[]) {
    const found = cssSites(text, index, inline, expressions, offsets);
    for (const entry of found.classes) classes.push(entry);
    for (const entry of found.styles) styles.push(entry);
  }

  function addVariables(entries: Entry[]) {
    for (const entry of entries) for (const reference of variables(entry)) styles.push(reference);
  }

  function addAttribute({ name, index, value }: SourceAttribute, scripts: ReturnType<typeof scriptSites>) {
    if (extension === 'html') name = name.toLowerCase();
    const [from, to] = value?.range ?? [index + name.length, index + name.length];
    const expressions = value?.expressions ?? [];
    if (name === 'class' || name === (extension === 'html' ? 'classname' : 'className')) {
      if (value?.kind === 'expression') {
        for (const entry of scripts.classExpression(value.range)) classes.push(entry);
      } else if (expressions.length) {
        addQuotedClasses(from, to, expressions, scripts);
      } else if (value) classes.push({ value: source.slice(from, to), index: from });
    } else if (extension === 'svelte' && name.startsWith('class:') && name.length > 6) {
      classes.push({ value: name.slice(6), index: index + 6 });
    } else if (extension === 'vue' && name === ':class' && value?.kind === 'quoted') {
      for (const entry of vueClassExpression(source.slice(from, to), from, helpers)) classes.push(entry);
    } else if (name === 'style' && value?.kind === 'quoted') {
      const text = source.slice(from, to);
      const decoded: Entry = extension === 'html' ? decodeStyleAttribute(text, from) : { value: text, index: from };
      addCss(decoded.value, from, true, expressions, decoded.offsets);
      for (const range of expressions) addVariables(scripts.expressionLiterals(range));
    } else if (name === 'style' && value?.kind === 'expression') {
      for (const property of scripts.styleObject(value.range)) {
        const [start, end] = property.range;
        styles.push({
          kind: 'declaration', property: property.name, index: property.index,
          value: source.slice(property.index, end), valueIndex: start, literal: property.static,
        });
        addVariables(property.literals);
      }
    } else if (extension === 'svelte' && name.startsWith('style:') && name.length > 6) {
      const property = name.slice(6).split('|', 1)[0];
      const literal = value?.kind === 'expression' ? scripts.literal(value.range) : undefined;
      styles.push({
        kind: 'declaration', property, index: index + 6,
        value: source.slice(index + 6, to + Number(value?.kind === 'expression' || value?.kind === 'quoted')),
        valueIndex: from, literal: (value?.kind === 'quoted' && expressions.length === 0) ||
          (literal !== undefined && !literal.value.includes('${}')),
      });
      if (value?.kind === 'expression') addVariables(scripts.expressionLiterals(value.range));
      if (value?.kind === 'quoted') {
        addVariables([{ value: maskExpressions(source.slice(from, to), from, expressions), index: from }]);
        for (const range of expressions) addVariables(scripts.expressionLiterals(range));
      }
    }
  }

  function addQuotedClasses(from: number, to: number, expressions: Range[], scripts: ReturnType<typeof scriptSites>) {
    let value = '';
    let offsets: number[] = [];
    let end = from;
    let start = from;
    const flush = () => {
      if (value) classes.push({ value, index: offsets[0], offsets: [...offsets, end] });
      value = '';
      offsets = [];
    };
    const append = (entry: Entry) => {
      for (const { 0: part, index } of entry.value.matchAll(/\s+|\S+/g)) {
        if (/^\s/.test(part)) flush();
        else {
          value += part;
          for (let pos = index; pos < index + part.length; pos++) offsets.push(entry.offsets?.[pos] ?? entry.index + pos);
          end = entry.offsets?.[index + part.length] ?? entry.index + index + part.length;
        }
      }
    };

    for (const range of expressions) {
      const [body, close] = range;
      const open = body - 1;
      append({ value: source.slice(start, open), index: start });
      const touchesText = (open > from && /\S/.test(source[open - 1])) ||
        (close + 1 < to && /\S/.test(source[close + 1]));
      const literal = touchesText ? scripts.literal(range) : undefined;
      if (literal) append(literal);
      else {
        if (touchesText) {
          append({ value: '${}', index: open, offsets: [open, open, close, close + 1] });
        }
        for (const branch of scripts.classExpression(range)) classes.push(branch);
      }
      start = close + 1;
    }
    append({ value: source.slice(start, to), index: start });
    flush();
  }
}

// Named references that affect CSS tokenization, plus numeric references.
const STYLE_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&', apos: "'", bsol: '\\', colon: ':', comma: ',', equals: '=', excl: '!', gt: '>',
  lbrace: '{', lbrack: '[', lcub: '{', lowbar: '_', lpar: '(', lsqb: '[', lt: '<',
  NewLine: '\n', num: '#', period: '.', plus: '+', quot: '"', rbrace: '}', rbrack: ']',
  rcub: '}', rpar: ')', rsqb: ']', semi: ';', sol: '/', Tab: '\t',
  AMP: '&', GT: '>', LT: '<', QUOT: '"',
};

function decodeStyleAttribute(text: string, start: number): Entry {
  let value = '';
  const offsets: number[] = [];
  let end = 0;
  for (const match of text.matchAll(/&(?:#(?:[xX]([0-9a-fA-F]+)|(\d+));?|([a-zA-Z][a-zA-Z0-9]*);|((?:amp|gt|lt|quot|AMP|GT|LT|QUOT))(?![a-zA-Z0-9=]))/g)) {
    const [reference, hex, decimal, named, legacy] = match;
    const index = match.index;
    const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
    const decoded = named || legacy ? (Object.hasOwn(STYLE_ENTITIES, named ?? legacy) ? STYLE_ENTITIES[named ?? legacy] : undefined) :
      code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '\ufffd';
    if (decoded === undefined) continue;
    value += text.slice(end, index) + decoded;
    for (; end < index; end++) offsets.push(start + end);
    for (let pos = 0; pos < decoded.length; pos++) offsets.push(start + index);
    end += reference.length;
  }
  if (end === 0) return { value: text, index: start };
  value += text.slice(end);
  for (; end <= text.length; end++) offsets.push(start + end);
  return { value, index: start, offsets };
}

function locate(source: string, classes: Entry[], styles: StyleSite[]) {
  const byOffset = <T extends Entry>(entries: T[]) => new Map(entries.map(entry => [entry.index, entry]));
  const pendingClasses = byOffset(classes);
  const pendingStyles = byOffset(styles);
  const result = { classes: [] as Located<Entry>[], styles: [] as Located<StyleSite>[] };
  if (classes.length === 0 && styles.length === 0) return result;
  let line = 1;
  let column = 1;
  for (let index = 0; index <= source.length; index++, column++) {
    const classEntry = pendingClasses.get(index);
    const style = pendingStyles.get(index);
    if (classEntry) result.classes.push({ ...classEntry, line, column });
    if (style) result.styles.push({ ...style, line, column });
    if (source[index] === '\n' || (source[index] === '\r' && source[index + 1] !== '\n')) {
      line++;
      column = 0;
    }
  }
  return result;
}
