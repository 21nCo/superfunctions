import * as React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Switch } from '../index';

afterEach(() => cleanup());

const nativeLabels = {
  asChild: <Switch.Label asChild><label>Notify me</label></Switch.Label>,
  'a render element': <Switch.Label render={<label />}>Notify me</Switch.Label>,
  'a render callback': <Switch.Label render={({ props }) => <label {...props}>Notify me</label>} />,
};

// UIF-300 names the control by its label here; until then the generated reference stays out.
describe('React Switch beside a rendered Switch.Label', () => {
  it.each([
    [{}, null, null],
    [{ 'aria-label': 'Email alerts' }, 'Email alerts', null],
    [{ 'aria-labelledby': 'app-heading' }, null, 'app-heading'],
    [{ aria: { labelledby: 'app-heading' } }, null, 'app-heading'],
  ])('gives the control only the name attributes the app writes (%j)', (controlProps, label, labelledby) => {
    render(
      <Switch.Root>
        <Switch.HiddenInput />
        <Switch.Control {...controlProps} />
        <Switch.Label>Notify me</Switch.Label>
      </Switch.Root>,
    );
    const control = screen.getByRole('switch');
    expect(control.getAttribute('aria-label')).toBe(label);
    expect(control.getAttribute('aria-labelledby')).toBe(labelledby);
    expect(screen.getByText('Notify me').getAttribute('for')).toBe(control.id);
  });

  it.each(Object.entries(nativeLabels))('toggles once from a native label composed through %s', (_composition, label) => {
    const onCheckedChange = vi.fn();
    render(
      <Switch.Root render={<div />} onCheckedChange={onCheckedChange}>
        <Switch.HiddenInput />
        <Switch.Control />
        {label}
      </Switch.Root>,
    );
    fireEvent.click(screen.getByText('Notify me'));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
  });

  it('keeps the target the app gives its label', () => {
    render(<Switch.Root><Switch.Control /><Switch.Label {...{ htmlFor: 'app-control' }}>Notify me</Switch.Label></Switch.Root>);
    expect(screen.getByText('Notify me').getAttribute('for')).toBe('app-control');
  });
});
