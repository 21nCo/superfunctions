// @vitest-environment jsdom
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { serverContainer, useSsrHarness } from '../../svelte/tests/ssr-support';
import { settle } from '../../svelte/tests/typing-support';
import ChoicesHarness from './fixtures/ChoicesHarness.svelte';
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

  it('works on a link from the server once loaded', async () => {
    const container = serverContainer(renderSsr({}));
    expect(document.querySelectorAll('a, button')).toHaveLength(1);
    const { assertQuiet } = hydrateStrict(container, {});
    await settle();
    await fireEvent.focus(screen.getByRole('link', { name: 'Guide' }));
    await settle();
    expect(open()).toBe('open');
    assertQuiet();
  });
});
