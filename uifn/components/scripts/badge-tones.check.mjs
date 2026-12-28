import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createStyledDelivery } from '../../../scripts/uifn-delivery-generator.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const output = createStyledDelivery(root).outputs['uifn/recipes/src/generated/component-recipes.ts'];
const recipes = JSON.parse(output.split('export const COMPONENT_RECIPES = ')[1].split(' as const;')[0]);
const styles = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');

for (const tone of ['warning', 'info']) {
  test(`${tone} is a Badge recipe variant with its own theme colors`, () => {
    const components = Object.values(recipes).filter(({ variants }) => variants.includes(tone));
    assert.deepEqual(components.map(({ component }) => component), ['badge']);

    const selector = `:where([data-uifn-component="badge"]:is([data-variant="${tone}"], [data-uifn-variant="${tone}"]))`;
    const rule = styles.split(`${selector} {`)[1]?.split('}')[0] ?? '';
    assert.ok(rule.includes(`--uifn-badge-bg: var(--uifn-color-${tone}-solid,`));
    assert.ok(rule.includes(`--uifn-badge-fg: var(--uifn-color-${tone}-contrast,`));
  });
}
