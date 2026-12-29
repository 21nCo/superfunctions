import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const styles = readFileSync(new URL('../../styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const forcedQuery = '@media (forced-colors: active) {';
const forcedStart = styles.indexOf(forcedQuery);
const forcedBodyStart = forcedStart + forcedQuery.length;
let forcedBodyEnd = forcedBodyStart;
let depth = 1;
while (forcedStart >= 0 && depth > 0 && forcedBodyEnd < styles.length) {
  const character = styles[forcedBodyEnd++];
  if (character === '{') depth++;
  if (character === '}') depth--;
}
const rulesIn = (css: string) =>
  [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, selector, body]) => ({ selector: selector.trim().replace(/\s+/g, ' '), body }));
const hidesNativeScrollbar = /(?:^|;)\s*scrollbar-width\s*:\s*none\s*(?:!\s*important\s*)?(?:;|$)/i;

const part = (name: string) => `[data-uifn-component="scroll-area"][data-uifn-part="${name}"]`;
const customPart = /\[data-uifn-component="scroll-area"\]\[data-uifn-part="(?:scrollbar|thumb|corner)"\]/;
const rest = rulesIn(styles.slice(0, forcedStart) + styles.slice(forcedBodyEnd)).filter(({ selector }) => customPart.test(selector));
const forced = rulesIn(styles.slice(forcedBodyStart, forcedBodyEnd - 1)).filter(({ selector }) => customPart.test(selector));
const shown = ':not([hidden], [data-uifn-unstyled="true"])';
const replaced = `:where(${part('root')}:has(> ${part('scrollbar')}${shown} > ${part('thumb')}${shown}) > ${part('viewport')})`;

const value = (rules: typeof rest, selector: string, property: string) => {
  const matches = rules.filter((rule) => rule.selector === selector);
  expect(matches, selector).toHaveLength(1);
  return matches[0].body.match(new RegExp(`(?:^|[;\\s])${property}: ([^;]+);`))?.[1];
};

describe('styled custom scrollbar', () => {
  it('paints the bar, thumb and corner with UIfn tokens only', () => {
    const paints = rest.flatMap(({ body }) => [...body.matchAll(/(?:^|[;\s])(?:background(?:-[\w-]+)?|border-radius|transition)\s*:\s*([^;}]+)/g)].map(([, paint]) => paint.trim()));
    expect(paints.length).toBeGreaterThan(0);
    for (const paint of paints) expect(paint).toMatch(/^(?:0|transparent|var\(--uifn-[\w-]+(?:, 999px)?\))$/);
    for (const { selector } of rest) expect(selector).toMatch(/^:where\(.*\)$/);
  });

  it('gives the thumb a different token at rest, on hover and while dragged', () => {
    const paints = ['', ':hover', ':active'].map((state) => value(rest, `:where(${part('thumb')}${state})`, 'background'));
    expect(paints).toEqual(['var(--uifn-component-border-strong)', 'var(--uifn-component-fg-muted)', 'var(--uifn-component-fg)']);
    const order = ['', ':hover', ':active'].map((state) => rest.findIndex(({ selector }) => selector === `:where(${part('thumb')}${state})`));
    expect(order).toEqual([...order].sort((first, second) => first - second));
  });

  it('hides the native bar only while a styled custom bar with its thumb is rendered', () => {
    const hiding = rulesIn(styles).filter(({ selector, body }) =>
      body.includes('scrollbar-width: none;') || hidesNativeScrollbar.test(body) || selector.includes('::-webkit-scrollbar'));
    expect(hiding.map(({ selector }) => selector)).toEqual([replaced]);
    // Without the custom bar the viewport keeps its thin themed native one.
    expect(value(rulesIn(styles), `:where(${part('viewport')})`, 'scrollbar-width')).toBe('thin');
    // A display on the custom parts would show the ones the core hides.
    for (const { selector, body } of [...rest, ...forced]) expect(body, selector).not.toMatch(/(?:^|[;\s])display:/);
  });

  it('leaves both axes to the native bar if either overflowing axis lacks a complete custom bar', () => {
    const bar = (axis: string) => `:has(> ${part('scrollbar')}[data-orientation="${axis}"]${shown} > ${part('thumb')}${shown})`;
    const oneBar = `${part('root')}[data-corner]:not([data-corner="false"]):not(${bar('vertical')}${bar('horizontal')})`;
    const all = rulesIn(styles);
    const native = `:where(${oneBar} > ${part('viewport')})`;
    expect(value(all, native, 'scrollbar-width')).toBe('thin');
    const fallback = `${part('root')}[data-uifn-native-scrollbars]`;
    expect(value(all, `:where(${fallback} > [data-uifn-part="viewport"])`, 'scrollbar-width')).toBe('thin');
    const overlays = `:where(${fallback}:not([data-uifn-checking-scrollbars]) > :is([data-uifn-part="scrollbar"], [data-uifn-part="corner"]))`;
    expect(value(all, overlays, 'visibility')).toBe('hidden');
    expect(value(all, overlays, 'pointer-events')).toBe('none');
    // Equal specificity, so the later rule wins.
    const index = (selector: string) => all.findIndex((rule) => rule.selector === selector);
    expect(index(native)).toBeGreaterThan(index(replaced));
  });

  it('draws the bar, thumb and corner with system colors in forced colors', () => {
    expect(forcedStart).toBeGreaterThanOrEqual(0);
    expect(depth).toBe(0);
    const styled = ':not([data-uifn-unstyled="true"])';
    expect(value(forced, `:where( ${part('scrollbar')}, ${part('corner')} ):where(${styled})`, 'background')).toBe('Canvas');
    expect(value(forced, `:where(${part('thumb')}${styled})`, 'background')).toBe('CanvasText');
    expect(value(forced, `:where(${part('thumb')}:is(:hover, :active)${styled})`, 'background')).toBe('Highlight');
  });
});
