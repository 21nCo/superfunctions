import * as React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it.each(['asChild', 'render'] as const)('toggles once from a native label composed through %s', (composition) => {
    const onCheckedChange = vi.fn();
    render(
      <Switch.Root render={<div />} onCheckedChange={onCheckedChange}>
        <Switch.HiddenInput />
        <Switch.Control />
        {composition === 'asChild'
          ? <Switch.Label asChild><label>Notify me</label></Switch.Label>
          : <Switch.Label render={<label />}>Notify me</Switch.Label>}
      </Switch.Root>,
    );
    const label = screen.getByText<HTMLLabelElement>('Notify me');
    const control = screen.getByRole('switch', { name: 'Notify me' });
    fireEvent.click(label);
    expect(label.control).toBe(control);
    expect(control.getAttribute('aria-checked')).toBe('true');
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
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

  describe.each(['direct', 'wrapped'] as const)('with a %s render callback', (shape) => {
    it.each([
      [{ 'aria-label': 'Email alerts' }, 'Email alerts'],
      [{ 'aria-label': ' ' }, 'Notify me'],
      [{ 'aria-labelledby': 'app-heading' }, 'Account alerts'],
    ] as const)('uses the name from the returned button (%j)', (targetProps, name) => {
      render(
        <Switch.Root>
          <span id="app-heading">Account alerts</span>
          <Switch.HiddenInput />
          <Switch.Control render={({ props }) => {
            const button = <button {...props} {...targetProps} />;
            return shape === 'wrapped' ? <span><>{button}</></span> : button;
          }} />
          <Switch.Label>Notify me</Switch.Label>
        </Switch.Root>,
      );
      expect(screen.getByRole('switch', { name })).toBeTruthy();
    });
  });

  describe.each(['asChild', 'render'] as const)('with the control composed through %s', (composition) => {
    function renderComposedSwitch(
      targetProps: React.ComponentProps<'button'>,
      { withLabel = true, controlProps = {} }: { withLabel?: boolean; controlProps?: Record<string, string | undefined> } = {},
    ) {
      const target = <button role="switch" {...targetProps} />;
      render(
        <Switch.Root>
          <Switch.HiddenInput />
          {composition === 'asChild'
            ? <Switch.Control {...controlProps} asChild>{target}</Switch.Control>
            : <Switch.Control {...controlProps} render={target} />}
          {withLabel ? <Switch.Label>Notify me</Switch.Label> : null}
        </Switch.Root>,
      );
      return screen.getByRole('switch');
    }

    it('is the text of the rendered Switch.Label when the target has no name', () => {
      const control = renderComposedSwitch({ 'aria-label': ' ' });
      expect(control.getAttribute('aria-labelledby')).toBe(screen.getByText('Notify me').id);
    });

    it.each([true, false])('keeps the target\'s aria-labelledby (Switch.Label: %s)', (withLabel) => {
      const control = renderComposedSwitch({ 'aria-labelledby': 'app-heading' }, { withLabel });
      expect(control.getAttribute('aria-labelledby')).toBe('app-heading');
    });

    it.each([true, false])('is the target\'s aria-label (Switch.Label: %s)', (withLabel) => {
      const control = renderComposedSwitch(
        { 'aria-label': 'Email alerts' },
        { withLabel, controlProps: { 'aria-label': undefined } },
      );
      expect(control.getAttribute('aria-label')).toBe('Email alerts');
      expect(control.hasAttribute('aria-labelledby')).toBe(false);
    });

    it('prefers a name on Switch.Control to the same attribute on the target', () => {
      const control = renderComposedSwitch(
        { 'aria-label': 'Target name' },
        { controlProps: { 'aria-label': 'Email alerts' } },
      );
      expect(control.getAttribute('aria-label')).toBe('Email alerts');
      expect(control.hasAttribute('aria-labelledby')).toBe(false);
    });
  });
});
