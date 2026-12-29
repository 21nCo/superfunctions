import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';

import { compileReact, compileSvelte } from '../dist/index.mjs';
import { canvasMetadata, component, text } from './compile-fixtures.mjs';
import { example } from './fixtures.mjs';
import { alternatives, titleComponents } from './title-fixtures.mjs';

const withNodes = (...nodes) => ({ ...example, nodes });

/** The paths both targets report, after checking that they report the same and write code only without problems. */
function problems(document) {
  const [react, svelte] = [compileReact, compileSvelte].map((compile) => compile(document, canvasMetadata));
  for (const result of [react, svelte]) assert.equal(Object.hasOwn(result, 'code'), result.ok);
  assert.deepEqual(svelte.diagnostics, react.diagnostics);
  for (const { reason } of react.diagnostics ?? []) assert.ok(reason);
  return (react.diagnostics ?? []).map(({ path }) => path);
}

const titlePath = ['/nodes/0/slots/title'];

for (const id of ['alert-dialog', 'dialog', 'drawer', 'floating-panel', 'popover', 'tour']) {
  const props = id === 'tour' ? { steps: [{ id: 'intro', title: 'Introduction', target: '#target' }] } : {};
  const overlay = (slots) => problems(withNodes(component(id, props, slots)));

  test(`${id} content without a title is reported`, () => {
    assert.deepEqual(overlay({ content: [text('Body')] }), titlePath);
    assert.deepEqual(overlay({ content: [] }), titlePath);
    // The compiler adds the content around a description.
    assert.deepEqual(overlay({ description: [text('Details')] }), titlePath);
  });

  test(`${id} content with an empty or blank title is reported`, () => {
    for (const title of [[], [text('')], [text(' \n\t\u00a0')], [text(' '), text('')]]) {
      assert.deepEqual(overlay({ content: [text('Body')], title }), titlePath);
      assert.deepEqual(overlay({ title }), titlePath);
    }
    assert.deepEqual(overlay({ title: [alternatives([text('Settings')], [text(' ')])] }), titlePath);
  });

  test(`${id} compiles with a title, or without content`, () => {
    for (const title of [
      [text('Settings')],
      [text(' '), text('Settings')],
      [component('badge', {}, { root: [text('Settings')] })],
      [alternatives([text('Settings')], [text('Preferences')])],
      [text('Settings'), alternatives([], [text('!')])],
    ]) {
      assert.deepEqual(overlay({ content: [text('Body')], title }), []);
      assert.deepEqual(overlay({ title, description: [text('Details')] }), []);
    }
    assert.deepEqual(overlay({}), []);
    if (id !== 'tour') assert.deepEqual(overlay({ trigger: [text('Open')] }), []);
  });
}

test('an overlay without a title is reported at its place inside other nodes', () => {
  const inner = component('popover', {}, { content: [] });
  assert.deepEqual(problems(withNodes(component('dialog', {}, { title: [text('Settings')], content: [text('Body'), alternatives([], [inner])] }))), [
    '/nodes/0/slots/content/1/alternatives/1/nodes/0/slots/title',
  ]);
});

test('content of a primitive that takes its name elsewhere needs no title', () => {
  for (const id of ['card', 'hover-card', 'menu', 'tooltip']) {
    assert.deepEqual(problems(withNodes(component(id, {}, { content: [text('Body')] }))), []);
  }
});

test('a component in a title counts only when it shows text there', () => {
  const titled = (node) => problems(withNodes(component('dialog', {}, { title: [node], content: [] })));
  for (const node of titleComponents.named) assert.deepEqual(titled(node), [], JSON.stringify(node));
  for (const node of titleComponents.unnamed) assert.deepEqual(titled(node), titlePath, JSON.stringify(node));
});

const date = (year, month, day) => ({ calendar: 'gregory', year, month, day });

for (const name of ['value', 'defaultValue']) {
  const picker = (value, id = 'date-picker') => problems(withNodes(component(id, { [name]: value })));

  test(`a date picker ${name} in the first or last month of JavaScript dates is reported`, () => {
    for (const value of [date(-271821, 4, 20), date(-271821, 4, 30), date(275760, 9, 1), date(275760, 9, 13)]) {
      assert.deepEqual(picker(value), [`/nodes/0/props/${name}`]);
    }
  });

  test(`a date picker ${name} in any other month compiles`, () => {
    for (const value of [date(-271821, 5, 1), date(275760, 8, 31), date(275759, 9, 1), date(-271820, 4, 20), date(2028, 2, 29)]) {
      assert.deepEqual(picker(value), []);
    }
    // A date input draws no month.
    assert.deepEqual(picker(date(275760, 9, 1), 'date-input'), []);
  });
}

test('the example designs compile', () => {
  const directory = new URL('../examples/', import.meta.url);
  const files = readdirSync(directory).filter((file) => file.endsWith('.uifn.json'));
  assert.ok(files.length > 0);
  for (const file of files) assert.deepEqual(problems(JSON.parse(readFileSync(new URL(file, directory), 'utf8'))), []);
});
