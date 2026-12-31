import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { createStyledDelivery } from '../../../scripts/uifn-delivery-generator.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
// Read the stylesheet produced for the package without writing generated files.
const styles = createStyledDelivery(root).outputs['uifn/components/styles.css'].replace(/\/\*[\s\S]*?\*\//g, '');
const [base, preferences] = styles.split('@media (pointer: coarse) {');
const [touch] = preferences?.split('@media (prefers-reduced-motion: reduce) {') ?? [];
const forcedColors = styles.split('@media (forced-colors: active) {')[1]?.split('@media')[0];

function rules(css) {
  return [...(css ?? '').matchAll(/([^{}]+)\{([^{}]*)\}/g)];
}

function declaration(element, property, { css = base, pseudo = '' } = {}) {
  const valuePattern = new RegExp(`(?:^|[;\\s])(?:${property}):\\s*([^;]+);`);
  for (const [, selector, body] of rules(css).reverse()) {
    const value = body.match(valuePattern)?.[1];
    if (!value) continue;
    const target = selector.trim();
    if (pseudo && !target.endsWith(pseudo)) continue;
    const host = pseudo ? target.slice(0, -pseudo.length) : target;
    if (host.includes('::') || !host.includes('[data-uifn-component')) continue;
    // User-interaction validity is tested by browsers. Here only the authored selectors are matched.
    if (element.matches(host.replaceAll(':user-invalid', ':not(*)'))) return value;
  }
}

const { document } = new JSDOM('').window;
function field(tag, component, part) {
  const element = document.createElement(tag);
  element.dataset.uifnComponent = component;
  element.dataset.uifnPart = part;
  document.body.replaceChildren(element);
  return element;
}

function nativeSelect() {
  return field('select', 'select', 'native');
}

function colorInput() {
  const element = field('input', 'input', 'root');
  element.type = 'color';
  return element;
}

for (const [name, create] of [['native select', nativeSelect], ['color input', colorInput]]) {
  test(`${name} has field paint, sizing, focus, disabled and invalid states`, () => {
    const element = create();
    assert.match(declaration(element, 'border'), /--uifn-component-border/);
    assert.match(declaration(element, 'background|background-color'), /--uifn-component-bg/);
    assert.equal(declaration(element, 'color'), 'var(--uifn-component-fg)');
    element.focus();
    assert.match(declaration(element, 'outline'), /solid var\(--uifn-color-focus-ring/);
    element.blur();
    element.disabled = true;
    assert.match(declaration(element, 'background|background-color'), /--uifn-disabled-control-bg/);
    assert.equal(declaration(element, 'cursor'), 'not-allowed');
    element.disabled = false;
    element.setAttribute('aria-invalid', 'true');
    assert.equal(declaration(element, 'border-color'), 'var(--uifn-component-danger)');
    assert.equal(declaration(element, 'border-style', { css: forcedColors }), 'dashed');

    const sizeProperty = name === 'native select' ? '--uifn-selection-size-override' : '--uifn-control-block-size';
    for (const size of ['sm', 'md', 'lg']) {
      element.dataset.uifnSize = size;
      assert.match(declaration(element, sizeProperty), new RegExp(`--uifn-control-size-${size}`));
      assert.match(declaration(element, 'font-size', { css: touch }), /^max\(16px,/);
    }
  });
}

test('single-line native select uses a text-colored arrow and restores the system arrow in forced colors', () => {
  const element = nativeSelect();
  assert.match(declaration(element, 'block-size'), /--uifn-selection-size/);
  assert.match(declaration(element, 'background-image'), /^linear-gradient\(.*currentColor/);
  assert.match(declaration(element, 'background-position'), /^right .*, right /);
  assert.ok(declaration(element, 'padding-inline-end'));
  element.dir = 'rtl';
  assert.match(declaration(element, 'background-position'), /^left .*, left /);
  assert.equal(declaration(element, 'appearance', { css: forcedColors }), 'auto');
  assert.equal(declaration(element, 'background-image', { css: forcedColors }), 'none');
  assert.equal(declaration(element, 'border-color', { css: forcedColors }), 'CanvasText');
});

test('native list boxes and hidden form mirrors do not acquire a dropdown arrow or fixed height', () => {
  for (const [attribute, value] of [['multiple', ''], ['size', '3'], ['hidden', ''], ['aria-hidden', 'true']]) {
    const element = nativeSelect();
    element.setAttribute(attribute, value);
    assert.equal(declaration(element, 'block-size'), undefined, attribute);
    assert.equal(declaration(element, 'background-image'), undefined, attribute);
    if (attribute === 'hidden') assert.equal(declaration(element, 'display'), 'none !important');
  }
});

test('the color field is square and removes the browser swatch insets', () => {
  const element = colorInput();
  assert.match(declaration(element, 'inline-size'), /--uifn-control-block-size/);
  assert.equal(declaration(element, 'block-size'), declaration(element, 'inline-size'));
  assert.equal(declaration(element, 'padding', { pseudo: '::-webkit-color-swatch-wrapper' }), '0');
  assert.equal(declaration(element, 'border', { pseudo: '::-webkit-color-swatch' }), '0');
  assert.equal(declaration(element, 'border', { pseudo: '::-moz-color-swatch' }), '0');
  assert.equal(declaration(element, 'padding', { pseudo: '::-moz-color-swatch' }), '0');
});
