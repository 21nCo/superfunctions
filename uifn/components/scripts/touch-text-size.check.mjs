import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

// iOS zooms the page when a focused field's text is under 16px. This reads the published stylesheet and fails when a
// field has no touch rule that keeps it at 16px or more. uifn/dom/browser/touch-text-size.spec.ts checks what
// browsers compute from it.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const styles = read('../styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
const catalog = JSON.parse(read('../../catalog/generated/catalog.json'));

const TOUCH_QUERY = '@media (pointer: coarse) {';
const size = (name, fallback) => `max(16px, var(--uifn-typography-size-${name}, ${fallback}))`;
const SIZES = { sm: size('sm', '.8125rem'), md: size('md', '.875rem'), lg: size('lg', '1rem') };

function blockAt(css, open) {
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1;
    if (css[index] === '}' && (depth -= 1) === 0) return { body: css.slice(open + 1, index), end: index + 1 };
  }
  throw new Error('Unclosed block in styles.css');
}

const fontRules = (css) => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, selector, body]) => {
  const value = body.match(/(?:^|[;\s])(?:font-size|font):\s*([^;]+);/)?.[1];
  return value ? [{ selector: selector.trim(), value }] : [];
});

const start = styles.indexOf(TOUCH_QUERY);
assert.notEqual(start, -1, 'styles.css has a block for devices whose main pointer is a finger');
const touch = blockAt(styles, start + TOUCH_QUERY.length - 1);
const touchRules = fontRules(touch.body);

// Every rule has zero specificity, so the last one that matches wins.
const touchSize = (element) => touchRules.findLast(({ selector }) => element.matches(selector))?.value;

const { document } = new JSDOM('').window;
function field(component, part, element, attributes = {}) {
  const node = document.createElement(element);
  for (const [name, value] of Object.entries({ component, part, ...attributes })) node.setAttribute(`data-uifn-${name}`, value);
  return node;
}

const isTextPart = ({ id, element }) => id !== 'hiddenInput' && (/^(?:input|textarea|select)$/.test(element) || id === 'segment');
const textParts = catalog.primitives.flatMap(({ id, anatomy }) => anatomy.filter(isTextPart).map((part) => [id, part.id, part.element]));

test('the catalog lists the fields this check is for', () => {
  const names = textParts.map(([component, part]) => `${component}.${part}`);
  for (const name of [
    'input.root', 'textarea.root', 'select.native', 'combobox.input', 'number-input.input', 'password-input.input',
    'tags-input.input', 'date-input.segment', 'date-picker.segment', 'input-group.input', 'input-group.textarea',
  ]) assert.ok(names.includes(name), name);
});

for (const [component, part, element] of [...textParts, ['date-picker', 'input', 'div'], ['field', 'control', 'input']]) {
  test(`${component}.${part} is at least 16px in every size`, () => {
    assert.equal(touchSize(field(component, part, element)), SIZES.md);
    for (const name of ['sm', 'md', 'lg']) {
      const expected = part === 'root' || `${component}.${part}` === 'select.native' ? SIZES[name] : SIZES.md;
      assert.equal(touchSize(field(component, part, element, { size: name })), expected, name);
    }
  });
}

for (const element of ['input', 'textarea', 'select']) {
  test(`a native ${element} in a field control is at least 16px`, () => {
    const control = field('field', 'control', 'div');
    const native = control.appendChild(document.createElement(element));
    assert.equal(touchSize(native), 'max(16px, 1em)');
  });
}

test('no rule after the touch block sets the text size of a field again', () => {
  const later = fontRules(styles.slice(touch.end)).filter(({ selector }) => !/^(?:from|to|\d+%)$/.test(selector));
  for (const [component, part, element] of textParts) {
    for (const { selector } of later) assert.ok(!field(component, part, element).matches(selector), `${component}.${part}: ${selector}`);
  }
});

test('other parts keep their size on touch', () => {
  for (const [component, part, element] of [['button', 'root', 'button'], ['select', 'trigger', 'button'], ['field', 'label', 'label']]) {
    assert.equal(touchSize(field(component, part, element)), undefined, `${component}.${part}`);
  }
});
