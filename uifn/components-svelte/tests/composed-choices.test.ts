// @vitest-environment jsdom
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { serverContainer, useSsrHarness } from '../../svelte/tests/ssr-support';
import { settle } from '../../svelte/tests/typing-support';
import { Checkbox, FileUpload, RadioGroup } from '../src/composed/index.js';
import ChoicesHarness from './fixtures/ChoicesHarness.svelte';
import ChoicesStartHarness from './fixtures/ChoicesStartHarness.svelte';
import TooltipTriggerHarness from './fixtures/TooltipTriggerHarness.svelte';

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'composed-choices-ssr-entry.ts');

afterEach(() => cleanup());

const app = () => JSON.parse(screen.getByTestId('app').textContent ?? '[]') as unknown[];
const checkbox = () => screen.getByRole('checkbox', { name: 'Agree' });
const radio = (name: string) => screen.getByRole('radio', { name });
const fileInput = () => document.querySelector<HTMLInputElement>('input[type=file]')!;
const sent = (name: string) => new FormData(screen.getByTestId<HTMLFormElement>('form')).getAll(name);

/** What the browser does when the person chooses files. */
async function choose(...names: string[]): Promise<void> {
  const files = names.map((name) => new File(['x'], name, { type: 'application/pdf' }));
  Object.defineProperty(fileInput(), 'files', { configurable: true, value: files });
  await fireEvent.change(fileInput());
  await settle();
}

function spies() {
  return { onChecked: vi.fn(), onRegion: vi.fn(), onFiles: vi.fn() };
}

async function changeByText(): Promise<void> {
  await fireEvent.click(screen.getByText('Agree'));
  await fireEvent.click(screen.getByText('United States'));
  await settle();
}

describe('composed Checkbox, RadioGroup and FileUpload', () => {
  it.each([true, false])('change once from a click on the text and reach the form (bound: %s)', async (bound) => {
    const { onChecked, onRegion, onFiles } = spies();
    render(ChoicesHarness, { bound, onChecked, onRegion, onFiles });
    await settle();
    await changeByText();
    await choose('proof.pdf');
    expect(checkbox().getAttribute('aria-checked')).toBe('true');
    expect(radio('United States').getAttribute('aria-checked')).toBe('true');
    expect(radio('Europe').getAttribute('aria-checked')).toBe('false');
    expect([sent('agree'), sent('region')]).toEqual([[bound ? 'yes' : 'on'], ['us']]);
    expect(onChecked.mock.calls).toEqual([[true]]);
    expect(onRegion.mock.calls).toEqual([['us']]);
    expect(onFiles.mock.calls.map(([files]) => files.map(({ name }: File) => name))).toEqual([['proof.pdf']]);
    expect(app()).toEqual(bound ? [true, 'us', ['proof.pdf']] : [false, 'eu', []]);
  });

  it('follow values the app sets, without reporting them back', async () => {
    const { onChecked, onRegion, onFiles } = spies();
    render(ChoicesHarness, { onChecked, onRegion, onFiles });
    await settle();
    await fireEvent.click(screen.getByTestId('set'));
    await settle();
    expect(checkbox().getAttribute('aria-checked')).toBe('true');
    expect(radio('United States').getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('[data-uifn-component="file-upload"]')?.getAttribute('data-state')).toBe('accepted');
    expect([onChecked, onRegion, onFiles].flatMap(({ mock }) => mock.calls)).toEqual([]);
  });

  it('pass names, required, accept, multiple and disabled to the native inputs', async () => {
    const { rerender } = render(ChoicesHarness, {});
    await settle();
    expect(document.querySelector('input[type=checkbox]')).toMatchObject({ name: 'agree', value: 'yes', required: true, disabled: false });
    expect(fileInput()).toMatchObject({ name: 'proof', accept: '.pdf', multiple: true, required: true, disabled: false });
    expect(screen.getByRole('radiogroup', { name: 'Region' }).getAttribute('aria-required')).toBe('true');
    expect(radio('Moon')).toMatchObject({ disabled: true });
    await fireEvent.click(screen.getByText('Moon'));
    await settle();
    expect(app()[1]).toBe('eu');

    await rerender({ disabled: true });
    await settle();
    await changeByText();
    expect(app()).toEqual([false, 'eu', []]);
    expect(screen.getByRole('button', { name: 'Add proof' })).toMatchObject({ disabled: true });
  });

  it('open the picker from the button', async () => {
    render(ChoicesHarness, {});
    await settle();
    const opened = vi.fn();
    fileInput().addEventListener('click', opened);
    await fireEvent.click(screen.getByRole('button', { name: 'Add proof' }));
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('take their names from snippets or aria-label, and the recipe props on every part', async () => {
    render(ChoicesHarness, { rich: true });
    await settle();
    expect(screen.getAllByRole('checkbox').map((box) => box.getAttribute('aria-label'))).toEqual([null, 'Select row']);
    await fireEvent.click(screen.getByTestId('terms'));
    await settle();
    expect(screen.getByRole('checkbox', { name: 'I accept the terms' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('radiogroup', { name: 'Region' })).toBeTruthy();
    expect(screen.getAllByRole('radio').map((item) => document.getElementById(item.getAttribute('aria-labelledby')!)?.textContent?.trim())).toEqual(['Europe!', 'United States!', 'Moon!']);
    expect(screen.getByRole('button', { name: 'Attach a file' })).toBeTruthy();
    for (const part of document.querySelectorAll('[data-uifn-component]')) expect(part.getAttribute('data-uifn-size')).toBe('sm');
  });
});

describe('composed RadioGroup without a value', () => {
  const { renderSsr, hydrateStrict } = useSsrHarness(entry, 'renderChoicesStart', ChoicesStartHarness);
  const chosen = () => screen.getAllByRole('radio').filter((item) => item.getAttribute('aria-checked') === 'true').length;
  const form = () => screen.getByTestId<HTMLFormElement>('form');

  it.each([
    ['bound to null', { start: null }],
    ['bound to undefined', { start: undefined }],
    ['unbound', { bound: false }],
  ])('starts empty on the server and in the browser, then takes a choice (%s)', async (_name, start) => {
    const onRegion = vi.fn();
    const props = { ...start, required: true, onRegion };
    const container = serverContainer(renderSsr(props));
    expect([chosen(), sent('region'), form().checkValidity()]).toEqual([0, [], false]);
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    expect([chosen(), sent('region'), form().checkValidity(), app()]).toEqual([0, [], false, [null]]);
    expect(onRegion).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByText('Europe'));
    await settle();
    expect([chosen(), sent('region'), form().checkValidity()]).toEqual([1, ['eu'], true]);
    expect(onRegion.mock.calls).toEqual([['eu']]);
    assertQuiet();
  });

  it.each([null, undefined])('is empty again when the app sets %s', async (start) => {
    render(ChoicesStartHarness, { start });
    await settle();
    await fireEvent.click(screen.getByText('Europe'));
    await settle();
    expect([chosen(), app()]).toEqual([1, ['eu']]);
    await fireEvent.click(screen.getByTestId('clear'));
    await settle();
    expect([chosen(), sent('region'), app()]).toEqual([0, [], [null]]);
  });

  it.each([
    ['unset, enabled default', { start: undefined, defaultValue: 'eu' }, 'eu'],
    ['null, enabled default', { start: null, defaultValue: 'eu' }, null],
    ['unset, disabled default', { start: undefined, defaultValue: 'moon' }, null],
  ])('gives the form and the app the same start (%s)', async (_name, props, expected) => {
    const inForm = expected ? [expected] : [];
    const container = serverContainer(renderSsr(props));
    expect([chosen(), sent('region')]).toEqual([inForm.length, inForm]);
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    expect([chosen(), sent('region'), app()]).toEqual([inForm.length, inForm, [expected]]);
    await fireEvent.click(screen.getByText('United States'));
    await settle();
    expect([sent('region'), app()]).toEqual([['us'], ['us']]);
    assertQuiet();
  });

  it('starts on the first enabled choice and tells the app when it may not be empty', async () => {
    const props = { start: null, nullable: false };
    const container = serverContainer(renderSsr(props));
    expect(sent('region')).toEqual(['eu']);
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    expect([radio('Europe').getAttribute('aria-checked'), sent('region'), app()]).toEqual(['true', ['eu'], ['eu']]);
    assertQuiet();
  });
});

describe('what the app gives a composed choice', () => {
  it('reaches the item adapter whole, and its keys and form values are used', async () => {
    const onValueChange = vi.fn();
    const items = [
      { value: 'same', label: 'Europe', id: 1, code: 'EU-1' },
      { value: 'same', label: 'United States', id: 2, code: 'US-2' },
      { value: 'same', label: 'Moon', id: 3, code: 'MO-3', disabled: true },
    ];
    type Item = (typeof items)[number];
    const itemAdapter = { getKey: (item: Item) => item.id, getTextValue: (item: Item) => item.label, serialize: (item: Item) => item.code };
    render(RadioGroup, { items, itemAdapter, name: 'region', 'aria-label': 'Region', defaultValue: '1', onValueChange } as never);
    await settle();
    const inputs = () => [...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].map(({ value, checked, disabled }) => [value, checked, disabled]);
    expect(inputs()).toEqual([['EU-1', true, false], ['US-2', false, false], ['MO-3', false, true]]);
    await fireEvent.click(screen.getByText('United States'));
    await settle();
    expect(inputs()).toEqual([['EU-1', false, false], ['US-2', true, false], ['MO-3', false, true]]);
    expect(radio('United States').getAttribute('aria-checked')).toBe('true');
    expect(onValueChange.mock.calls).toEqual([['2']]);
  });

  it('shows and announces the text the item adapter gives', async () => {
    const items = [{ value: 'eu', label: 'Europe' }, { value: 'us', label: 'United States' }];
    const itemAdapter = { getKey: ({ value }: { value: string }) => value, getTextValue: ({ label }: { label: string }) => `${label} (region)` };
    render(RadioGroup, { items, itemAdapter, 'aria-label': 'Region' } as never);
    await settle();
    expect(screen.getAllByRole('radio', { name: /\(region\)$/ })).toHaveLength(2);
    expect(screen.getByText('Europe (region)')).toBeTruthy();
  });

  it.each([['checkbox', Checkbox], ['button', FileUpload]] as const)('names and explains the %s itself', async (role, component) => {
    const { rerender } = render(component as typeof Checkbox, { label: 'Own text', 'aria-labelledby': 'page-name', 'aria-describedby': 'page-help' });
    await settle();
    const control = screen.getByRole(role);
    const references = () => [control.getAttribute('aria-labelledby'), control.getAttribute('aria-describedby')];
    expect(references()).toEqual(['page-name', 'page-help']);
    expect(document.querySelectorAll('[aria-labelledby="page-name"], [aria-describedby="page-help"]')).toHaveLength(1);
    await rerender({ 'aria-labelledby': undefined, 'aria-describedby': undefined });
    await settle();
    expect(screen.getByRole(role, { name: 'Own text' })).toBe(control);
    expect(references()[1]).toBeNull();
  });
});

describe('focus on a composed choice', () => {
  it.each([
    ['checkbox', Checkbox, { label: 'Own text' }],
    ['button', FileUpload, { label: 'Own text' }],
    ['radio', RadioGroup, { items: [{ value: 'own', label: 'Own text' }], 'aria-label': 'Region' }],
  ] as const)('reaches the app from the %s', async (role, component, props) => {
    const onfocus = vi.fn();
    const onblur = vi.fn();
    render(component as typeof Checkbox, { ...props, onfocus, onblur } as never);
    await settle();
    const control = screen.getByRole(role);
    control.focus();
    control.blur();
    expect([onfocus, onblur].map(({ mock }) => mock.calls.map(([event]) => event.target))).toEqual([[control], [control]]);
  });

  it.each(['checkbox', 'button'] as const)('shows the tooltip around the %s', async (role) => {
    render(TooltipTriggerHarness, { choice: role });
    await settle();
    const control = screen.getByRole(role, { name: 'Guide' });
    control.focus();
    await waitFor(() => expect(screen.getByRole('tooltip').id).toBe(control.getAttribute('aria-describedby')));
    control.blur();
    await waitFor(() => expect(screen.getByTestId('open').textContent).toBe('closed'));
  });
});

describe('a tooltip around a FileUpload', () => {
  it('opens from the button and is placed against it, not against the wider area around it', async () => {
    render(TooltipTriggerHarness, { choice: 'button' });
    await settle();
    const control = screen.getByRole('button', { name: 'Guide' });
    const area = document.querySelector('[data-uifn-component="file-upload"][data-uifn-part="root"]')!;
    const measured = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    try {
      await fireEvent.pointerEnter(area, { pointerType: 'mouse' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(screen.getByTestId('open').textContent).toBe('closed');
      await fireEvent.pointerEnter(control, { pointerType: 'mouse' });
      await waitFor(() => expect(screen.getByTestId('open').textContent).toBe('open'));
      await waitFor(() => expect(measured.mock.contexts).toContain(control));
      expect(measured.mock.contexts).not.toContain(area);
      await fireEvent.pointerLeave(control);
      await waitFor(() => expect(screen.getByTestId('open').textContent).toBe('closed'));
    } finally {
      measured.mockRestore();
    }
  });
});

describe('composed choices from the server', () => {
  const { renderSsr, hydrateStrict } = useSsrHarness(entry, 'renderChoices', ChoicesHarness);

  it.each([true, false])('show their names and values, then work once loaded (bound: %s)', async (bound) => {
    const { onChecked, onRegion, onFiles } = spies();
    const props = { bound, onChecked, onRegion, onFiles };
    const container = serverContainer(renderSsr(props));
    expect(checkbox().getAttribute('aria-checked')).toBe('false');
    expect(radio('Europe').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('button', { name: 'Add proof' })).toBeTruthy();
    expect(sent('region')).toEqual(['eu']);
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    await changeByText();
    await choose('proof.pdf');
    expect([onChecked.mock.calls, onRegion.mock.calls, onFiles.mock.calls.length]).toEqual([[[true]], [['us']], 1]);
    assertQuiet();
  });
});

describe('composed Tooltip around the app\'s own control', () => {
  const { renderSsr, hydrateStrict } = useSsrHarness(entry, 'renderTooltipTrigger', TooltipTriggerHarness);
  const open = () => screen.getByTestId('open').textContent;
  const registered = (element: Element) => waitFor(() => expect(screen.getByRole('tooltip').id).toBe(element.getAttribute('aria-describedby')));

  it.each([['link', false], ['button', true]] as const)('leaves one %s, which shows it on hover and focus', async (role, component) => {
    const onclick = vi.fn();
    render(TooltipTriggerHarness, { component, onclick });
    await settle();
    const control = screen.getByRole(role, { name: 'Guide' });
    expect(document.querySelectorAll('a, button')).toHaveLength(1);

    await fireEvent.pointerEnter(control, { pointerType: 'mouse' });
    await waitFor(() => expect(open()).toBe('open'));
    await registered(control);
    await fireEvent.pointerLeave(control);
    await waitFor(() => expect(open()).toBe('closed'));

    await fireEvent.focus(control);
    await settle();
    expect(open()).toBe('open');
    await fireEvent.keyDown(control, { key: 'Escape' });
    await settle();
    expect(open()).toBe('closed');

    await fireEvent.click(control);
    expect(onclick).toHaveBeenCalledTimes(1);
  });

  it.each([['its own button', { own: true }], ['the app\'s link', {}], ['the app\'s Button', { component: true }]])('keeps the help text of %s beside the tooltip', async (_name, props) => {
    const { rerender } = render(TooltipTriggerHarness, { ...props, describedby: 'help more-help' });
    await settle();
    const described = () => screen.getByText('Guide', { selector: 'a, button' }).getAttribute('aria-describedby');
    expect(described()).toBe('help more-help');
    await rerender({ open: true });
    await settle();
    expect(described()).toBe(`help more-help ${screen.getByRole('tooltip').id}`);
    await rerender({ open: false });
    await settle();
    expect(described()).toBe('help more-help');
  });

  it.each([
    ['its own button', { own: true }],
    ['the app\'s link', {}],
  ].flatMap(([name, props]) => [undefined, '', 'help'].map((describedby) => [name, describedby, { ...(props as object), describedby }] as const)))('names an open tooltip on %s from the server on (help: %j)', async (_name, describedby, start) => {
    const props = { ...start, open: true };
    const container = serverContainer(renderSsr(props));
    const expectBoth = () => expect(screen.getByText('Guide', { selector: 'a, button' }).getAttribute('aria-describedby'))
      .toBe([describedby, screen.getByRole('tooltip').id].filter(Boolean).join(' '));
    expectBoth();
    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    expectBoth();
    assertQuiet();
  });

  it('keeps the link\'s own id, class and address', async () => {
    render(TooltipTriggerHarness, {});
    await settle();
    const link = screen.getByRole('link');
    expect([link.id, link.className, link.getAttribute('href'), link.hasAttribute('type'), link.hasAttribute('role')]).toEqual(['guide', 'app-link', '#guide', false, false]);
  });

  it.each([false, true])('is placed against the control the app shows (replaced: %s)', async (replaced) => {
    const { rerender } = render(TooltipTriggerHarness, {});
    await settle();
    if (replaced) await rerender({ swapped: true });
    const link = screen.getByRole('link');
    const measured = vi.spyOn(link, 'getBoundingClientRect');
    await rerender({ open: true });
    await waitFor(() => expect(measured).toHaveBeenCalled());
    await registered(link);
  });

  it('follows the control the app replaces, removes and brings back while it is open', async () => {
    const { rerender } = render(TooltipTriggerHarness, { open: true });
    await settle();
    await registered(screen.getByRole('link'));
    const measured = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    const placedAgainst = (element: Element) => waitFor(() => expect(measured.mock.contexts).toContain(element));
    try {
      const first = screen.getByRole('link');
      await rerender({ swapped: true });
      const second = screen.getByRole('link');
      expect(second).not.toBe(first);
      await placedAgainst(second);
      await registered(second);

      await rerender({ removed: true });
      await settle();
      measured.mockClear();
      await rerender({ removed: false });
      const third = screen.getByRole('link');
      await placedAgainst(third);
      expect(measured.mock.contexts).not.toContain(second);
      expect(open()).toBe('open');
    } finally {
      measured.mockRestore();
    }
  });

  it.each([undefined, 'app"]'])('works on a link from the server once loaded (id prefix: %s)', async (idPrefix) => {
    const container = serverContainer(renderSsr({ idPrefix }));
    expect(document.querySelectorAll('a, button')).toHaveLength(1);
    const { assertQuiet } = hydrateStrict(container, {});
    await settle();
    const link = screen.getByRole('link', { name: 'Guide' });
    const measured = vi.spyOn(link, 'getBoundingClientRect');
    await fireEvent.focus(link);
    await settle();
    expect(open()).toBe('open');
    await waitFor(() => expect(measured).toHaveBeenCalled());
    assertQuiet();
  });
});
