import { readFileSync } from 'node:fs';
import postcss, { type AtRule, type Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

// What the button, toggle and badge rules declare. uifn/dom/browser/button-badge-feedback.spec.ts measures what
// browsers draw from them: text inside its box, different fills and 4.5:1 text in every palette.
const styles = postcss.parse(readFileSync(new URL('../styles.css', import.meta.url), 'utf8'));
const rules: Rule[] = [];
styles.walkRules((rule) => { rules.push(rule); });

const part = (component: string, name = 'root') => `[data-uifn-component="${component}"][data-uifn-part="${name}"]`;

/** The last value each property gets from the rules whose selector contains every given piece, and no `:` state. */
function declared(...pieces: string[]): Record<string, string> {
  return Object.fromEntries(rules
    .filter(({ selector }) => pieces.every((piece) => selector.includes(piece)) && !/:hover|:active|:focus|:disabled/.test(selector))
    .flatMap(({ nodes }) => nodes.flatMap((node) => (node.type === 'decl' ? [[node.prop, node.value]] : []))));
}

describe('button and badge text', () => {
  it.each(['button', 'toggle', 'badge'])('lets long %s text wrap outside table cells', (component) => {
    const root = component === 'badge'
      ? declared(`:where(${part(component)})`)
      : declared(`:where(${part('button')}, ${part('toggle')})`);
    expect(root['overflow-wrap']).toBe('anywhere');
    expect(root['white-space']).toBe('normal');
    const width = component === 'badge' ? root : declared(part(component), ':not(td *, th *,');
    expect(width['max-inline-size']).toBe('100%');
    expect(declared(part(component), ':not(:has(*), td *, th *')).toMatchObject({ display: 'inline-block' });
    expect(declared(part(component), ':is(td, th) :is(')).toEqual({
      'overflow-wrap': 'normal',
      'white-space': 'nowrap',
    });
  });
});

describe('button hover feedback', () => {
  it.each(['outline', 'danger-outline', 'ghost', 'secondary', 'link'])('tints the %s fill with its own text colour', (variant) => {
    const own = declared(part('button'), `[data-uifn-variant="${variant}"]`);
    const shared = variant === 'danger-outline' ? { ...declared(part('button'), '[data-uifn-variant="outline"]'), ...own } : own;
    expect(shared['--uifn-action-hover-bg']).toBe('var(--uifn-action-tint-hover)');
    expect(shared['--uifn-action-hover-fg']).toBe('var(--uifn-action-tint-hover-fg)');
  });

  it('uses the hover colour of a theme for the primary button only', () => {
    const primary = declared(`:where(${part('button')}, ${part('toggle')})`);
    expect(primary['--uifn-action-hover-bg']).toContain('var(--uifn-component-primary-hover,');
    expect(primary['--uifn-action-hover-fg']).toContain('var(--uifn-component-primary-hover-ink,');
    const danger = declared(`:where(${part('button')}[data-uifn-variant="danger"])`);
    expect(danger['--uifn-action-hover-bg']).toBe('var(--uifn-action-solid-hover)');
    expect(danger['--uifn-action-hover-fg']).toBe('var(--uifn-component-solid-hover-ink, var(--uifn-action-bg))');
  });

  it('keeps a hover colour in browsers without relative colours', () => {
    const derived = rules.filter(({ nodes }) => nodes.some((node) => node.type === 'decl' && node.value.includes('oklch(from')));
    expect(derived.length).toBeGreaterThan(0);
    for (const { parent } of derived) {
      expect(parent?.type === 'atrule' && (parent as AtRule).name).toBe('supports');
      expect((parent as AtRule).params).toContain('sign(');
    }
    const shared = declared(`:where(${part('button')}, ${part('toggle')})`);
    expect(shared['--uifn-action-solid-hover']).toBe('var(--uifn-component-solid-hover, var(--uifn-action-fg))');
    expect(shared['--uifn-action-tint-hover']).toBe('var(--uifn-component-tint-hover, var(--uifn-action-fg))');
    expect(shared['--uifn-action-tint-hover-fg']).toBe('var(--uifn-component-tint-hover-ink, var(--uifn-component-bg))');
    const secondary = declared(part('button'), '[data-uifn-variant="secondary"]');
    expect(secondary['--uifn-action-tint-hover-fg']).toBe('var(--uifn-component-tint-hover-ink, var(--uifn-action-bg))');
  });
});
