import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { Switch } from '../index.js';

const disposers: Array<() => void> = [];

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

function renderSwitch(controlProps: Record<string, string>, withLabel = true) {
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
});
