import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { Switch } from '../index.js';

const disposers: Array<() => void> = [];

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

function renderSwitch(controlProps: Parameters<typeof Switch.Control>[0], withLabel = true) {
  const host = document.createElement('div');
  document.body.append(host);
  disposers.push(render(() => (
    <Switch.Root>
      <Switch.HiddenInput />
      <Switch.Control {...controlProps} />
      {withLabel ? <Switch.Label data-testid="label">Notify me</Switch.Label> : null}
    </Switch.Root>
  ), host));
  return {
    control: host.querySelector('[role="switch"]')!,
    label: host.querySelector('[data-testid="label"]'),
  };
}

describe('Solid Switch.Control accessible name', () => {
  it('is the text of the rendered Switch.Label', () => {
    const { control, label } = renderSwitch({});
    expect(label?.textContent).toBe('Notify me');
    expect(control.getAttribute('aria-labelledby')).toBe(label?.id);
  });

  it.each([true, false])('keeps an explicit aria-labelledby (Switch.Label: %s)', (withLabel) => {
    const { control } = renderSwitch({ 'aria-labelledby': 'app-heading' }, withLabel);
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');
  });

  it.each([true, false])('is an explicit aria-label (Switch.Label: %s)', (withLabel) => {
    const { control } = renderSwitch({ 'aria-label': 'Email alerts' }, withLabel);
    expect(control.getAttribute('aria-label')).toBe('Email alerts');
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
  });

  it('uses the label only while a render callback supplies no explicit name', async () => {
    const [name, setName] = createSignal<string | undefined>('Email alerts');
    const [reference, setReference] = createSignal<string | undefined>();
    const { control, label } = renderSwitch({
      render: (api) => <span><button {...api.props()} aria-label={name()} aria-labelledby={reference()} /></span>,
    });
    await Promise.resolve();
    expect(control.getAttribute('aria-label')).toBe('Email alerts');
    expect(control.hasAttribute('aria-labelledby')).toBe(false);

    setName(undefined);
    await Promise.resolve();
    expect(control.getAttribute('aria-labelledby')).toBe(label?.id);

    setReference('app-heading');
    await Promise.resolve();
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');

    setReference(undefined);
    await Promise.resolve();
    expect(control.getAttribute('aria-labelledby')).toBe(label?.id);
  });
});
