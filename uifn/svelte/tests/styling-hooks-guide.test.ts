import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { compile } from 'svelte/compiler';
import { tick } from 'svelte';
import { afterEach, expect, it } from 'vitest';
import catalog from '../../catalog/generated/catalog.json';
import { createStylingHooks, stylingHooksMarkdown } from '../../catalog/src/styling-hooks.mjs';
import vectors from '../../evidence/generated/phase-14/phase-14-public-vectors.json';
import { assemblePhase14Trace, capturePhase14Checkpoint, phase14TraceMarkers } from '../../parity/src/trace.mjs';
import StylingHooksExample from './fixtures/StylingHooksExample.svelte';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(path.join(here, 'fixtures/StylingHooksExample.svelte'), 'utf8');
const guide = readFileSync(path.join(here, '../../docs/content/docs/theming.md'), 'utf8');

afterEach(() => {
  cleanup();
  document.head.querySelector('style[data-example]')?.remove();
});

it('is the example the theming guide shows', () => {
  expect(guide).toContain(`\`\`\`svelte\n${source.replace('../../lib/index.js', '@uifn/svelte')}\`\`\``);
});

it('keeps the checked-in styling hooks reference in sync with the catalog', () => {
  const reference = readFileSync(path.join(here, '../../docs/reference/styling-hooks.md'));
  expect(reference.equals(Buffer.from(stylingHooksMarkdown(catalog))),
    'Run node uifn/catalog/write-styling-hooks.mjs to regenerate the reference').toBe(true);
});

it.each([
  '../../react/README.md',
  '../../solid/README.md',
  '../README.md',
])('links %s to the generated reference', (file) => {
  const readme = readFileSync(path.join(here, file), 'utf8');
  expect(readme).toContain('https://github.com/21nCo/superfunctions/blob/dev/uifn/docs/reference/styling-hooks.md');
});

it.each([
  'autocomplete', 'color-picker', 'combobox', 'context-menu', 'date-picker', 'floating-panel',
  'hover-card', 'menu', 'popover', 'select', 'tooltip', 'tour',
])('lists %s placement hooks on the positioner and its content fallback', (scope) => {
  const primitive = createStylingHooks(catalog).find(({ id }) => id === scope)!;
  for (const id of ['positioner', 'content']) {
    const part = primitive.parts.find((candidate) => candidate.id === id)!;
    expect(part.attributes.filter(({ source }) => source === 'dom').map(({ name }) => name)).toEqual([
      'data-side', 'data-align', 'data-reference-hidden', 'data-escaped',
    ]);
  }
  const contentRow = stylingHooksMarkdown(catalog).split('\n')
    .find((row) => row.includes(`| \`${scope}\` | \`content\` |`));
  expect(contentRow).toContain('when no positioner is rendered');
});

it.each(['context-menu', 'menu'])('lists %s placement hooks on submenu content without widening the table', (scope) => {
  const rows = stylingHooksMarkdown(catalog).split('\n').filter((line) => line.startsWith('| '));
  const row = rows.find((line) => line.includes(`| \`${scope}\` | \`submenu-content\` |`))!;
  for (const text of ['data-state="…"', 'data-side="…"', 'data-align="…"', '`data-reference-hidden`', '`data-escaped`', 'see below the table']) {
    expect(row).toContain(text);
  }
  // The longest cell sets the column widths, so this one must stay shorter than the content part's.
  const content = rows.find((line) => line.includes(`| \`${scope}\` | \`content\` |`))!;
  const lastCell = (line: string) => line.split(' | ').at(-1)!;
  expect(lastCell(row).length).toBeLessThan(lastCell(content).length);
});

it('limits submenu content placement hooks to the element that the binding positions', () => {
  const [, note] = stylingHooksMarkdown(catalog).split('A `submenu-content` part has the placement hooks only while');
  const [contextMenu, explicit] = note!.split('\n- ').slice(1);
  for (const text of [
    'taller than the viewport and the binding caps its height',
    'outermost absolutely or fixed positioned element',
    "absent when your styles keep control of the menu's height or overflow, or already fix the part to the viewport",
  ]) expect(contextMenu).toContain(text);
  expect(explicit).toContain('In ContextMenu and Menu, when the `submenus` option of `@uifn/dom` lists the part without a positioner');
});

/** The data a parity trace records for one part that renders `attributes`. */
function tracedData(primitiveId: string, part: string, attributes: Record<string, string>) {
  const vector = vectors.vectors.find((candidate) => candidate.primitiveId === primitiveId)!;
  const element = document.body.appendChild(document.createElement('div'));
  const markers = { [phase14TraceMarkers.run]: vector.id, [phase14TraceMarkers.part]: part };
  for (const [name, value] of Object.entries({ ...markers, 'data-state': 'open', ...attributes })) element.setAttribute(name, value);
  const checkpoint = capturePhase14Checkpoint(vector.id, 'initial', { getSnapshot: () => ({ state: {} }) }, 1);
  element.remove();
  return assemblePhase14Trace({
    vector, runtime: { environmentErrors: [], callbacks: [] }, run: { actions: [], checkpoints: [checkpoint] }, cleanup: {},
  }).parts[0].parts[0].data;
}

it.each([
  ['accordion', 'root', 'root'],
  ['menu', 'submenuTrigger', 'submenu-trigger'],
  // The shared vector mounts Toast's root as Toast.Provider, which renders the viewport.
  ['toast', 'root', 'viewport'],
])('records the styling hooks of %s.%s in a parity trace only when they differ', (scope, id, part) => {
  const hooks = { 'data-scope': scope, 'data-part': part };
  expect(tracedData(scope, id, hooks)).toEqual({ state: 'open' });
  expect(tracedData(scope, id, { ...hooks, 'data-scope': 'other' })).toEqual({ state: 'open', scope: 'other' });
  expect(tracedData(scope, id, { ...hooks, 'data-part': 'other' })).toEqual({ state: 'open', part: 'other' });
  expect(tracedData(scope, id, { 'data-part': part })).toEqual({ state: 'open', scope: null });
  expect(tracedData(scope, id, { 'data-scope': scope })).toEqual({ state: 'open', part: null });
  expect(tracedData(scope, id, {})).toEqual({ state: 'open', scope: null, part: null });
});

it.each(['reference-hidden', 'escaped'])('records %s of a placed part as true only when the attribute is present and empty', (flag) => {
  const hooks = { 'data-scope': 'popover', 'data-part': 'positioner' };
  const placed = { ...hooks, 'data-uifn-positioned': 'true' };
  const recorded = { state: 'open', 'uifn-positioned': true, 'reference-hidden': false, escaped: false };
  expect(tracedData('popover', 'positioner', placed)).toEqual(recorded);
  expect(tracedData('popover', 'positioner', { ...placed, [`data-${flag}`]: '' })).toEqual({ ...recorded, [flag]: true });
  for (const wrong of ['false', 'true', 'other']) {
    expect(tracedData('popover', 'positioner', { ...placed, [`data-${flag}`]: wrong })).toEqual({ ...recorded, [flag]: wrong });
  }
  // A part that is not placed records neither flag.
  expect(tracedData('popover', 'positioner', hooks)).toEqual({ state: 'open' });
});

it('styles a Tabs trigger and a Menu item through their attributes', async () => {
  const { container } = render(StylingHooksExample);
  const scope = [...container.querySelector('.settings')!.classList].find((name) => name.startsWith('svelte-'))!;
  const { css, warnings } = compile(source, { filename: 'StylingHooksExample.svelte', cssHash: () => scope });
  expect(warnings).toEqual([]);
  const style = document.head.appendChild(document.createElement('style'));
  style.dataset.example = '';
  style.textContent = css!.code;

  const profile = screen.getByRole('tab', { name: 'Profile' });
  const billing = screen.getByRole('tab', { name: 'Billing' });
  expect(getComputedStyle(profile).cursor).toBe('pointer');
  expect(getComputedStyle(profile).boxShadow).not.toBe('');
  expect(getComputedStyle(billing).boxShadow).toBe('');
  await fireEvent.click(billing);
  await tick();
  expect(getComputedStyle(profile).boxShadow).toBe('');
  expect(getComputedStyle(billing).boxShadow).not.toBe('');

  const trigger = screen.getByRole('button', { name: 'Actions' });
  expect(getComputedStyle(trigger).cursor).not.toBe('pointer');
  await fireEvent.click(trigger);
  await tick();
  const [rename, remove] = screen.getAllByRole('menuitem', { hidden: true });
  expect(getComputedStyle(rename!).paddingTop).toBe('0.375rem');
  expect(rename!.hasAttribute('data-highlighted')).toBe(true);
  expect(getComputedStyle(rename!).backgroundColor).not.toBe(getComputedStyle(remove!).backgroundColor);
});
