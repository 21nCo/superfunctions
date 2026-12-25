import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { measureDisplayContrastRatio } from '../../../tokens/src/index';

const styles = readFileSync(new URL('../styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const forcedStart = styles.indexOf('@media (forced-colors: active)');
const rules = (css: string) => [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const isMarker = ({ selector }: { selector: string }) =>
  selector.includes('[data-uifn-component="table"][data-uifn-part="row"]:is([aria-selected="true"]') && selector.includes(':first-child');

const root = rules(styles).find(({ selector }) => selector === ':where([data-uifn-component="table"][data-uifn-part="root"])')!.body;
const stickyHead = rules(styles).find(({ body }) => /position: sticky;[\s\S]*inset-block-start: 0;/.test(body) && body.includes('table-header'))?.body ?? '';
const markers = rules(styles.slice(0, forcedStart)).filter(isMarker);

/** Resolves nested var() references against the theme first, then the stylesheet, then the fallback. */
function resolve(value: string, theme: Record<string, string>): string {
  const reference = value.trim().match(/^var\((--[\w-]+)(?:,\s*([\s\S]+))?\)$/);
  if (!reference) return value.trim();
  const [, name, fallback] = reference;
  if (theme[name]) return theme[name];
  const declared = name.startsWith('--uifn-color-') ? undefined : styles.match(new RegExp(`(?<![\\w-])${name}: ([^;]+);`))?.[1];
  return resolve(declared ?? fallback ?? '', theme);
}

function accentTokens(theme: string): Record<string, string> {
  const { tokens } = JSON.parse(readFileSync(new URL(`../../../theme/src/themes/${theme}.json`, import.meta.url), 'utf8'));
  return Object.fromEntries(Object.entries<{ $value: string }>(tokens.color.accent)
    .map(([step, token]) => [`--uifn-color-accent-${step}`, token.$value]));
}

describe('styled table accessibility', () => {
  it('pads scrolling by the same height the sticky header takes', () => {
    const height = 'var(--uifn-table-header-block-size, var(--uifn-data-row-size))';
    expect(root).toContain(`scroll-padding-block-start: calc(var(--uifn-table-header-rendered-size, ${height}) + var(--uifn-space-1, .25rem));`);
    expect(stickyHead).toContain(`block-size: ${height};`);
  });

  it('keeps the published height on the root that published it, so a nested table uses its own', () => {
    expect(root).toContain('--uifn-table-header-rendered-size: initial;');
  });

  it('marks selected rows with one logical border that needs no RTL override', () => {
    expect(markers).toHaveLength(1);
    const [{ selector, body }] = markers;
    expect(selector).not.toContain(':dir(');
    expect(selector).toContain(':not([data-uifn-unstyled="true"]) > ');
    expect(body).toContain('border-inline-start: var(--uifn-border-width-strong, 2px) solid var(--uifn-data-selected-marker);');
    expect(body).toMatch(/padding-inline-start: [^;]*--uifn-border-width-strong/);
    expect(body).not.toMatch(/box-shadow|(?:left|right):/);
  });

  it('draws the marker with a system colour in forced colors, after the invalid cell border', () => {
    const forced = rules(styles.slice(forcedStart));
    const marker = forced.findIndex(isMarker);
    expect(forced[marker]?.body).toContain('border-inline-start: var(--uifn-border-width-strong, 2px) solid HighlightText;');
    expect(marker).toBeGreaterThan(forced.map(({ selector }) => selector.includes('"table"') && selector.includes('aria-invalid')).lastIndexOf(true));
  });

  it.each(['uifn-light', 'uifn-dark', 'uifn-high-contrast-light', 'uifn-high-contrast-dark'])('keeps the marker at 3:1 or more on the selected fill in %s', (name) => {
    const theme = accentTokens(name);
    const marker = resolve(markers[0].body.match(/border-inline-start: [^;]*solid ([^;]+);/)![1], theme);
    const fill = resolve('var(--uifn-data-selected-bg)', theme);
    expect(measureDisplayContrastRatio(marker, fill)).toBeGreaterThanOrEqual(3);
  });
});
