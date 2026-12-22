import * as React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Switch } from '../index';

afterEach(() => cleanup());

function renderSwitch(controlProps: Record<string, string>, withLabel = true) {
  render(
    <Switch.Root>
      <Switch.HiddenInput />
      <Switch.Control {...controlProps} />
      {withLabel ? <Switch.Label>Notify me</Switch.Label> : null}
    </Switch.Root>,
  );
  return screen.getByRole('switch');
}

describe('React Switch.Control accessible name', () => {
  it('is the text of the rendered Switch.Label', () => {
    const control = renderSwitch({});
    expect(control.getAttribute('aria-labelledby')).toBe(screen.getByText('Notify me').id);
  });

  it.each([true, false])('keeps an explicit aria-labelledby (Switch.Label: %s)', (withLabel) => {
    const control = renderSwitch({ 'aria-labelledby': 'app-heading' }, withLabel);
    expect(control.getAttribute('aria-labelledby')).toBe('app-heading');
  });

  it.each([true, false])('is an explicit aria-label (Switch.Label: %s)', (withLabel) => {
    const control = renderSwitch({ 'aria-label': 'Email alerts' }, withLabel);
    expect(control.getAttribute('aria-label')).toBe('Email alerts');
    expect(control.hasAttribute('aria-labelledby')).toBe(false);
  });
});
