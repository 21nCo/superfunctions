import { lex, type Entry, type LexOptions, type Range, type SourceAttribute } from '@superfunctions/lint';
import { DecodingMode, EntityDecoder, htmlDecodeTree } from 'entities/decode';
import { tokenize } from '../tokenize';
import { cssSites, maskExpressions, variables, type StyleSite } from './css';
import { scriptSites, vueClassExpression } from './script';

export type { StyleDeclaration, StyleSite, StyleVariable } from './css';

const DEFAULT_HELPERS = ['cn', 'clsx', 'classnames', 'cva', 'tv', 'twMerge'];
const SCRIPT = /^(?:[jt]sx?|[cm]js)$/;
const JSX = /^(?:tsx|[cm]?jsx?)$/;
const STYLED_MARKUP = /^(?:svelte|vue|astro|html)$/;
const TYPED_SCRIPT = /^(?:tsx?|svelte|vue|astro)$/;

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
    const scripts = scriptSites(lexed, TYPED_SCRIPT.test(extension));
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
      } else if (value) classes.push(classText(from, to));
    } else if (extension === 'svelte' && name.startsWith('class:') && name.length > 6) {
      classes.push({ value: name.slice(6), index: index + 6 });
    } else if (extension === 'vue' && name === ':class' && value?.kind === 'quoted') {
      for (const entry of vueClassExpression(classText(from, to), helpers)) classes.push(entry);
    } else if (name === 'style' && value?.kind === 'quoted') {
      const text = source.slice(from, to);
      const decoded = extension === 'html' ? decodeAttribute(text, from) : { value: text, index: from };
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
        valueIndex: from, literal: value?.kind === 'unquoted' || (value?.kind === 'quoted' && expressions.length === 0) ||
          (literal !== undefined && !literal.value.includes('${}')),
      });
      if (value?.kind === 'expression') addVariables(scripts.expressionLiterals(value.range));
      if (value?.kind === 'unquoted') addVariables([{ value: source.slice(from, to), index: from }]);
      if (value?.kind === 'quoted') {
        addVariables([{ value: maskExpressions(source.slice(from, to), from, expressions), index: from }]);
        for (const range of expressions) addVariables(scripts.expressionLiterals(range));
      }
    }
  }

  function classText(from: number, to: number): Entry {
    return decodeAttribute(source.slice(from, to), from, JSX.test(extension) ? DecodingMode.Strict : DecodingMode.Attribute);
  }

  function addQuotedClasses(from: number, to: number, expressions: Range[], scripts: ReturnType<typeof scriptSites>) {
    let value = '';
    let offsets: number[] = [];
    let end = from;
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

    let chunk = classText(from, expressions[0][0] - 1);
    for (const [index, range] of expressions.entries()) {
      const [body, close] = range;
      const open = body - 1;
      append(chunk);
      const next = expressions[index + 1];
      const following = classText(close + 1, next ? next[0] - 1 : to);
      const touchesText = (chunk.value ? /\S$/.test(chunk.value) : open > from) ||
        (following.value ? /^\S/.test(following.value) : close + 1 < to);
      const literal = touchesText ? scripts.literal(range) : undefined;
      if (literal) append(literal);
      else {
        if (touchesText) {
          append({ value: '${}', index: open, offsets: [open, open, close, close + 1] });
        }
        for (const branch of scripts.classExpression(range)) classes.push(branch);
      }
      chunk = following;
    }
    append(chunk);
    flush();
  }
}

function decodeAttribute(text: string, start: number, mode = DecodingMode.Attribute): Entry {
  let ampersand = text.indexOf('&');
  if (ampersand === -1) return { value: text, index: start };
  let value = '';
  const offsets: number[] = [];
  let end = 0;
  let decoded = '';
  const decoder = new EntityDecoder(htmlDecodeTree, code => { decoded += String.fromCodePoint(code); });
  while (ampersand !== -1) {
    decoded = '';
    decoder.startEntity(mode);
    const consumed = decoder.write(text, ampersand + 1);
    const length = consumed < 0 ? decoder.end() : consumed;
    if (length > 0) {
      value += text.slice(end, ampersand) + decoded;
      for (; end < ampersand; end++) offsets.push(start + end);
      for (let pos = 0; pos < decoded.length; pos++) offsets.push(start + ampersand);
      end += length;
    }
    ampersand = text.indexOf('&', Math.max(end, ampersand + 1));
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
