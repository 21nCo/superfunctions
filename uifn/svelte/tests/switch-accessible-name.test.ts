import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import SwitchNativeLabelHarness from './fixtures/SwitchNativeLabelHarness.svelte';
import SwitchNameHarness from './fixtures/SwitchNameHarness.svelte';

const build = vi.hoisted(() => ({ production: false }));
vi.mock('esm-env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('esm-env')>();
  return { ...actual, get DEV() { return !build.production && actual.DEV; } };
});

const warn = vi.fn();
const development = { mode: 'development', warn } as const;

beforeEach(() => {
  build.production = false;
  warn.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

async function renderSwitch(props: Record<string, unknown>) {
  const view = render(SwitchNameHarness, { props: { environment: development, ...props } });
  await settle();
  return view;
}

function expectNoWarning(): void {
  expect(warn).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
}

describe('Switch.Control accessible name', () => {
  it.each(['before', 'after'] as const)('is the text of a Switch.Label rendered %s the hidden input', async (label) => {
    await renderSwitch({ label });
    const control = screen.getByRole('switch', { name: 'Notify me' });
    const labelPart = screen.getByTestId('label');
    expect(control.getAttribute('aria-labelledby')).toBe(labelPart.id);
    expect(labelPart.hasAttribute('for')).toBe(false);
    expectNoWarning();
  });

  it('still toggles once when the label text is clicked', async () => {
    await renderSwitch({ label: 'after' });
    await fireEvent.click(screen.getByTestId('label'));
    await settle();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it('warns once in development mode when nothing names it', async () => {
    const view = await renderSwitch({});
    expect(screen.getByRole('switch').hasAttribute('aria-labelledby')).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      code: 'UIFN_ACCESSIBLE_NAME_MISSING',
      component: 'Switch',
      part: 'control',
    }));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Switch.Control has no accessible name'));

    await view.rerender({ label: 'after' });
    await settle();
    await view.rerender({ label: undefined });
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('accepts text from the wrapping label when it labels the switch control', async () => {
    await renderSwitch({ nativeLabelText: 'Notify me', withHiddenInput: false });
    const control = screen.getByRole('switch', { name: 'Notify me' });
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
    expectNoWarning();
  });

  it('accepts text from a native label explicitly associated with the switch', async () => {
    await renderSwitch({ externalLabelText: 'Notify me' });
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBeTruthy();
    expectNoWarning();
  });

  it('warns when the wrapping label names the hidden input before the switch control', async () => {
    await renderSwitch({ nativeLabelText: 'Notify me' });
    expect(screen.getByRole('switch', { name: '' })).toBeTruthy();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'UIFN_ACCESSIBLE_NAME_MISSING' }));
  });

  it('warns when the hidden input mounts later and takes the wrapping label', async () => {
    const view = await renderSwitch({ nativeLabelText: 'Notify me', withHiddenInput: false });
    expectNoWarning();
    view.component.mountHiddenInput();
    await settle();
    expect(screen.getByRole('switch', { name: '' })).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('follows a label that mounts later and warns when it unmounts', async () => {
    const view = await renderSwitch({ label: 'after' });
    expectNoWarning();
    await view.rerender({ label: undefined });
    await settle();
    expect(screen.getByRole('switch').hasAttribute('aria-labelledby')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);

    await view.rerender({ label: 'before' });
    await settle();
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBeTruthy();
  });

  it('does not warn when a label mounts in the update that removes the aria-label', async () => {
    const view = await renderSwitch({ ariaLabel: 'Email alerts' });
    await view.rerender({ label: 'after', ariaLabel: undefined });
    await settle();
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBeTruthy();
    expectNoWarning();

    await view.rerender({ label: undefined });
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns when the aria-label is removed and no label mounts', async () => {
    const view = await renderSwitch({ ariaLabel: 'Email alerts' });
    await view.rerender({ ariaLabel: undefined });
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each(['aria-label', 'aria-labelledby'])('warns when %s is removed from the default control through bind:ref', async (attribute) => {
    const view = await renderSwitch(attribute === 'aria-label' ? { ariaLabel: 'Email alerts' } : { ariaLabelledby: 'app-heading' });
    expectNoWarning();
    view.component.controlElement()!.removeAttribute(attribute);
    await settle();
    expect(screen.getByRole('switch', { name: '' })).toBeTruthy();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'UIFN_ACCESSIBLE_NAME_MISSING' }));
  });

  it('warns in a development build with no environment prop', async () => {
    await renderSwitch({ environment: undefined });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Switch.Control has no accessible name'));
  });

  it('does not warn when the mode is production', async () => {
    await renderSwitch({ environment: { mode: 'production', warn } });
    expect(screen.getByRole('switch').hasAttribute('aria-labelledby')).toBe(false);
    expectNoWarning();
  });

  it.each([undefined, development])('keeps production builds silent (environment: %s)', async (environment) => {
    build.production = true;
    await renderSwitch({ environment });
    expectNoWarning();
  });

  it.each([undefined, 'after'] as const)('is an explicit aria-label (Switch.Label: %s)', async (label) => {
    await renderSwitch({ label, ariaLabel: 'Email alerts' });
    const control = screen.getByRole('switch', { name: 'Email alerts' });
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
    expectNoWarning();
  });

  it('treats a blank aria-label as no name', async () => {
    await renderSwitch({ ariaLabel: ' ' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'after'] as const)('keeps an explicit aria-labelledby (Switch.Label: %s)', async (label) => {
    await renderSwitch({ label, ariaLabelledby: 'app-heading' });
    expect(screen.getByRole('switch').getAttribute('aria-labelledby')).toBe('app-heading');
    expectNoWarning();
  });

  it('accepts a name a custom renderer writes on the element', async () => {
    await renderSwitch({ customRenderer: true, ariaLabel: 'Email alerts' });
    expect(screen.getByRole('switch', { name: 'Email alerts' })).toBeTruthy();
    expectNoWarning();
  });

  it('warns once when a custom renderer removes its only name', async () => {
    const view = await renderSwitch({ customRenderer: true, ariaLabel: 'Email alerts' });
    expectNoWarning();

    await view.rerender({ ariaLabel: undefined });
    await settle();
    expect(screen.getByRole('switch', { name: '' })).toBeTruthy();
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'UIFN_ACCESSIBLE_NAME_MISSING' }));

    await view.rerender({ ariaLabel: 'Account alerts' });
    await view.rerender({ ariaLabel: undefined });
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('uses the rendered label only while a custom renderer supplies no explicit name', async () => {
    const view = await renderSwitch({ customRenderer: true, label: 'after', ariaLabel: 'Email alerts' });
    const control = screen.getByRole('switch', { name: 'Email alerts' });
    expect(control.hasAttribute('aria-labelledby')).toBe(false);

    await view.rerender({ ariaLabel: ' ' });
    await settle();
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBe(control);
    expect(control.getAttribute('aria-labelledby')).toBe(screen.getByTestId('label').id);

    await view.rerender({ ariaLabel: 'Account alerts' });
    await settle();
    expect(screen.getByRole('switch', { name: 'Account alerts' })).toBe(control);
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
    expectNoWarning();
  });

  it('preserves the label reference a custom renderer writes on the element', async () => {
    await renderSwitch({ customRenderer: true, label: 'after', ariaLabelledby: 'custom-heading' });
    const control = screen.getByRole('switch');
    expect(control.getAttribute('aria-labelledby')).toBe('custom-heading');
    expectNoWarning();
  });
});

describe('a native label rendered through the Switch.Label snippet', () => {
  async function renderNativeLabel(props: Record<string, unknown> = {}) {
    const onCheckedChange = vi.fn();
    const view = render(SwitchNativeLabelHarness, { props: { onCheckedChange, ...props } });
    await settle();
    return { view, onCheckedChange, control: screen.getByRole('switch'), label: screen.getByTestId('label') };
  }

  it.each([true, false])('toggles the switch once when clicked beside a root that is not a label (spreads props: %s)', async (spread) => {
    const { onCheckedChange, control, label } = await renderNativeLabel({ spread });
    expect(label.getAttribute('for')).toBe(control.id);
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBe(control);
    label.click();
    await settle();
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(label.getAttribute('for')).toBe(control.id);
  });

  it.each(['ownFor', 'partFor'])('keeps a for of the app (%s) and falls back when it goes away', async (source) => {
    const { view, onCheckedChange, control, label } = await renderNativeLabel({ [source]: 'app-field' });
    expect(label.getAttribute('for')).toBe('app-field');
    control.click();
    await settle();
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
    expect(label.getAttribute('for')).toBe('app-field');

    await view.rerender({ [source]: undefined });
    await settle();
    expect(label.getAttribute('for')).toBe(control.id);
  });
});
