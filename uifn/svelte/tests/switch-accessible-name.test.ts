import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import SwitchNativeLabelHarness from './fixtures/SwitchNativeLabelHarness.svelte';
import SwitchNameHarness from './fixtures/SwitchNameHarness.svelte';
import { serverContainer, useSsrHarness } from './ssr-support';

const { renderSsr, hydrateStrict } = useSsrHarness('/tests/switch-name-ssr-entry.ts', 'renderSwitchNameSsr', SwitchNameHarness);

afterEach(() => cleanup());

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await tick();
    await Promise.resolve();
  }
}

async function renderSwitch(props: Record<string, unknown>) {
  const view = render(SwitchNameHarness, { props });
  await settle();
  return view;
}

function expectNamedByLabel(control: Element): void {
  expect(screen.getByRole('switch', { name: 'Notify me' })).toBe(control);
  expect(control.getAttribute('aria-labelledby')).toBe(screen.getByTestId('label').id);
}

describe('Switch.Control accessible name', () => {
  it.each(['before', 'after'] as const)('is the text of a Switch.Label rendered %s the hidden input', async (label) => {
    await renderSwitch({ label });
    expectNamedByLabel(screen.getByRole('switch'));
    expect(screen.getByTestId('label').hasAttribute('for')).toBe(false);
  });

  it('still toggles once when the label text is clicked', async () => {
    await renderSwitch({ label: 'after' });
    await fireEvent.click(screen.getByTestId('label'));
    await settle();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });

  it.each([false, true])('follows a label that mounts and unmounts (custom renderer: %s)', async (customRenderer) => {
    const view = await renderSwitch({ customRenderer });
    const control = screen.getByRole('switch');
    expect(control.hasAttribute('aria-labelledby')).toBe(false);

    await view.rerender({ label: 'after' });
    await settle();
    expectNamedByLabel(control);

    await view.rerender({ label: undefined });
    await settle();
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('prunes the reference before a Switch without a label is attached to the document', async () => {
    const container = document.createElement('div');
    render(SwitchNameHarness, { target: container });
    await settle();
    const control = container.querySelector('[role="switch"]')!;
    expect(control.hasAttribute('aria-labelledby')).toBe(false);

    document.body.append(container);
    await settle();
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
  });

  it.each([
    ['default', undefined], ['default', 'after'], ['custom', undefined], ['custom', 'after'],
  ] as const)('is an explicit aria-label (%s control, Switch.Label: %s)', async (kind, label) => {
    await renderSwitch({ label, ariaLabel: 'Email alerts', customRenderer: kind === 'custom' });
    expect(screen.getByRole('switch', { name: 'Email alerts' }).hasAttribute('aria-labelledby')).toBe(false);
  });

  it.each([
    ['default', undefined], ['default', 'after'], ['custom', undefined], ['custom', 'after'],
  ] as const)('keeps an explicit aria-labelledby (%s control, Switch.Label: %s)', async (kind, label) => {
    await renderSwitch({ label, ariaLabelledby: 'app-heading', customRenderer: kind === 'custom' });
    expect(screen.getByRole('switch').getAttribute('aria-labelledby')).toBe('app-heading');
  });

  it.each([false, true])('preserves an explicit aria-labelledby in snippet action parameters (before spread: %s)', async (actionLabelledbyBeforeSpread) => {
    const view = await renderSwitch({
      customRenderer: true,
      label: 'after',
      actionLabelledby: 'app-heading',
      actionLabelledbyBeforeSpread,
    });
    const control = screen.getByRole('switch');
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');

    await view.rerender({ actionLabelledby: 'another-heading' });
    await settle();
    expect(control.getAttribute('aria-labelledby')).toBe('another-heading');

    await view.rerender({ actionLabelledby: undefined });
    await settle();
    expectNamedByLabel(control);
  });

  it.each([false, true])('returns to the label while the app gives no name (custom renderer: %s)', async (customRenderer) => {
    const view = await renderSwitch({ customRenderer, label: 'after', ariaLabel: 'Email alerts' });
    const control = screen.getByRole('switch', { name: 'Email alerts' });

    await view.rerender({ ariaLabel: ' ' });
    await settle();
    expectNamedByLabel(control);

    await view.rerender({ ariaLabel: undefined, ariaLabelledby: 'app-heading' });
    await settle();
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');

    await view.rerender({ ariaLabelledby: undefined });
    await settle();
    expectNamedByLabel(control);
  });

  it('keeps an aria-labelledby prop equal to the generated one beside an aria-label', async () => {
    const view = await renderSwitch({ label: 'after' });
    const labelId = screen.getByTestId('label').id;
    await view.rerender({ ariaLabel: 'Email alerts', ariaLabelledby: labelId });
    await settle();
    expect(screen.getByRole('switch').getAttribute('aria-labelledby')).toBe(labelId);
  });
});

describe('a name written on the default control through bind:ref', () => {
  it('wins as aria-label, also after a toggle, and the label returns when it is removed', async () => {
    const view = await renderSwitch({ label: 'after' });
    const control = view.component.controlElement()!;
    control.setAttribute('aria-label', 'Email alerts');
    await settle();
    expect(screen.getByRole('switch', { name: 'Email alerts' })).toBe(control);
    expect(control.hasAttribute('aria-labelledby')).toBe(false);

    await fireEvent.click(control);
    await settle();
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByRole('switch', { name: 'Email alerts' })).toBe(control);

    control.removeAttribute('aria-label');
    await settle();
    expectNamedByLabel(control);
  });

  it('wins as aria-labelledby, also after a toggle, and the label returns when it is removed', async () => {
    const view = await renderSwitch({ label: 'after' });
    const control = view.component.controlElement()!;
    control.setAttribute('aria-labelledby', 'app-heading');
    await settle();
    await fireEvent.click(control);
    await settle();
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');

    control.removeAttribute('aria-labelledby');
    await settle();
    expectNamedByLabel(control);
  });

  it.each([
    ['aria-label', { ariaLabel: 'Email alerts' }],
    ['aria-labelledby', { ariaLabelledby: 'app-heading' }],
  ])('gives way to the label when the %s passed to the part is removed there', async (attribute, props) => {
    const view = await renderSwitch({ label: 'after', ...props });
    const control = view.component.controlElement()!;
    control.removeAttribute(attribute);
    await settle();
    expectNamedByLabel(control);
  });
});

describe('Switch.Control across server rendering and hydration', () => {
  it('keeps an aria-labelledby written before hydration', async () => {
    const props = { label: 'after' };
    const container = serverContainer(renderSsr(props));
    const control = container.querySelector('[role="switch"]')!;
    control.setAttribute('aria-labelledby', 'app-heading');

    const { assertQuiet } = hydrateStrict(container, props);
    await settle();
    assertQuiet();
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');
  });

  it.each(['after', undefined] as const)('adopts the generated reference from the server (Switch.Label: %s)', async (label) => {
    const container = serverContainer(renderSsr({ label }));
    const control = container.querySelector('[role="switch"]')!;
    // The server cannot know whether a later child renders the label.
    expect(control.getAttribute('aria-labelledby')).toBeTruthy();

    const { app, assertQuiet } = hydrateStrict(container, { label });
    await settle();
    assertQuiet();
    expect((app as { controlElement(): Element }).controlElement()).toBe(control);
    if (!label) {
      expect(control.hasAttribute('aria-labelledby')).toBe(false);
      return;
    }
    expectNamedByLabel(control);
    control.setAttribute('aria-label', 'Email alerts');
    await settle();
    expect(screen.getByRole('switch', { name: 'Email alerts' }).hasAttribute('aria-labelledby')).toBe(false);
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
