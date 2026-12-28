import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import SwitchNameHarness from './fixtures/SwitchNameHarness.svelte';

const warn = vi.fn();
const development = { mode: 'development', warn } as const;

beforeEach(() => {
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

  it.each([undefined, 'production'] as const)('does not warn when the mode is %s', async (mode) => {
    await renderSwitch({ environment: { mode, warn } });
    expect(screen.getByRole('switch').hasAttribute('aria-labelledby')).toBe(false);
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
    await renderSwitch({ customRenderer: true });
    expect(screen.getByRole('switch', { name: 'Notify me' })).toBeTruthy();
    expectNoWarning();
  });
});
