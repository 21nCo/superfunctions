import { lex, type Entry, type LexOptions, type SourceAttribute } from '@superfunctions/lint';
import { tokenize } from '../tokenize';
import { cssSites, variables, type StyleSite } from './css';
import { scriptSites, vueClassExpression } from './script';

export type { StyleDeclaration, StyleSite, StyleVariable } from './css';

const DEFAULT_HELPERS = ['cn', 'clsx', 'classnames', 'cva', 'tv', 'twMerge'];
const SCRIPT = /^(?:[jt]sx?|[cm]js)$/;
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
  const extension = /\.([a-z]+)$/i.exec(filePath)?.[1].toLowerCase() ?? '';
  if (extension === 'css') addCss(source, 0);
  else if (SCRIPT.test(extension) || STYLED_MARKUP.test(extension)) {
    const markup = STYLED_MARKUP.test(extension);
    const sites = markup ? extension as LexOptions['sites'] : /^[jt]sx$/.test(extension) ? 'jsx' : undefined;
    const lexed = lex(source, markup ? 'markup' : 'script', { sites });
    const scripts = scriptSites(lexed);
    for (const entry of scripts.helperClasses(new Set(classHelpers))) classes.push(entry);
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

  function addCss(text: string, index: number, inline = false) {
    const found = cssSites(text, index, inline);
    for (const entry of found.classes) classes.push(entry);
    for (const entry of found.styles) styles.push(entry);
  }

  function addAttribute({ name, index, value }: SourceAttribute, scripts: ReturnType<typeof scriptSites>) {
    if (extension === 'html') name = name.toLowerCase();
    const [from, to] = value?.range ?? [index + name.length, index + name.length];
    if (name === 'class' || name === (extension === 'html' ? 'classname' : 'className')) {
      if (value?.kind === 'expression') {
        for (const entry of scripts.classExpression(value.range)) classes.push(entry);
      } else if (value) classes.push({ value: source.slice(from, to), index: from });
    } else if (extension === 'svelte' && name.startsWith('class:') && name.length > 6) {
      classes.push({ value: name.slice(6), index: index + 6 });
    } else if (extension === 'vue' && name === ':class' && value?.kind === 'quoted') {
      for (const entry of vueClassExpression(source.slice(from, to), from)) classes.push(entry);
    } else if (name === 'style' && value?.kind === 'quoted') addCss(source.slice(from, to), from, true);
    else if (name === 'style' && value?.kind === 'expression') {
      for (const property of scripts.styleObject(value.range)) {
        const [start, end] = property.range;
        styles.push({
          kind: 'declaration', property: property.name, index: property.index,
          value: source.slice(property.index, end), valueIndex: start, literal: property.static,
        });
        if (property.literal) for (const reference of variables(property.literal)) styles.push(reference);
      }
    } else if (extension === 'svelte' && name.startsWith('style:') && name.length > 6) {
      const property = name.slice(6).split('|', 1)[0];
      const literal = value?.kind === 'expression' ? scripts.literal(value.range) : undefined;
      styles.push({
        kind: 'declaration', property, index: index + 6,
        value: source.slice(index + 6, to + Number(value?.kind === 'expression' || value?.kind === 'quoted')),
        valueIndex: from, literal: value?.kind === 'quoted' || (literal !== undefined && !literal.value.includes('${}')),
      });
      const text = literal ?? (value?.kind === 'quoted' ? { value: source.slice(from, to), index: from } : undefined);
      if (text) for (const reference of variables(text)) styles.push(reference);
    }
  }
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
