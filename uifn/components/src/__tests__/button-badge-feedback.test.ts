import { readFileSync } from 'node:fs';
import postcss, { type Rule } from 'postcss';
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
  const feedback = rules.filter(({ selector }) => selector.includes(part('button')) && selector.includes(':hover'));

  it('keeps the resting label while drawing the supplied fill', () => {
    const [fallback, shared] = feedback.filter(({ selector }) => selector.includes(part('toggle'))) as [Rule, Rule];
    expect(shared.nodes).toContainEqual(expect.objectContaining({ prop: 'background', value: 'var(--uifn-action-hover-bg, revert-layer)' }));
    expect(fallback.parent).toMatchObject({ type: 'atrule', params: 'uifn.reset' });
    expect(fallback.nodes).toContainEqual(expect.objectContaining({ prop: 'background-color', value: 'var(--_uifn-action-default-hover)' }));
    expect(shared.nodes).not.toContainEqual(expect.objectContaining({ prop: 'color' }));
  });

  it('uses relative colours only when supported', () => {
    const derived = rules.filter(({ nodes }) => nodes.some((node) => node.type === 'decl' && node.value.includes('color(from')));
    expect(derived).toHaveLength(1);
    const { parent } = derived[0]!;
    expect(parent?.type === 'atrule' && parent.name).toBe('supports');
  });

  it('uses the bounded hover luminance in the derived fill', () => {
    const derived = rules.find(({ nodes }) => nodes.some((node) => node.type === 'decl'
      && node.prop === '--_uifn-action-derived-hover' && node.value.startsWith('color(from ')));
    expect(derived?.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ prop: '--_uifn-action-hover-y', value: expect.stringMatching(/^clamp\(/) }),
      expect.objectContaining({ prop: '--_uifn-action-derived-hover', value: expect.stringContaining('var(--_uifn-action-hover-y)') }),
    ]));
  });

  it('leaves the secondary and pressed toggle label alone on fallback hover', () => {
    const tinted = rules.filter(({ selector }) => selector.includes(':hover')
      && ((selector.includes(part('button')) && selector.includes('[data-uifn-variant="secondary"]'))
        || (selector.includes(part('toggle')) && selector.includes('[aria-pressed="true"]'))));
    const reset = feedback.find(({ parent }) => parent?.type === 'atrule' && parent.params === 'uifn.reset');
    expect(reset).toBeDefined();
    for (const { nodes } of [reset!, ...tinted]) {
      expect(nodes).not.toContainEqual(expect.objectContaining({ prop: expect.stringMatching(/^(color|--uifn-action-fg)$/) }));
    }
  });

  it('strengthens the link underline using its resting ink', () => {
    const link = feedback.find(({ selector }) => selector.includes('[data-uifn-variant="link"]'));
    expect(link?.nodes).toContainEqual(expect.objectContaining({ prop: 'text-decoration-color', value: 'currentColor' }));
    expect(link?.nodes).not.toContainEqual(expect.objectContaining({ prop: expect.stringMatching(/^(color|--uifn-action-fg)$/) }));
  });
});
