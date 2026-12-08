import * as React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Switch, Toast } from '../index';

afterEach(() => cleanup());

const toasts = [{ id: 'a', title: 'Saved', duration: null }];

describe('React Toast.Action and Toast.Close', () => {
  it('render plain buttons that do not submit an enclosing form', () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Toast toasts={toasts}>
          <Toast.Root value="a">
            <Toast.Action value="a">Undo</Toast.Action>
            <Toast.Close value="a">Close</Toast.Close>
          </Toast.Root>
        </Toast>
      </form>,
    );
    for (const name of ['Undo', 'Close']) {
      const button = screen.getByText(name);
      expect(button.getAttribute('type')).toBe('button');
      expect(button.hasAttribute('role')).toBe(false);
    }
    fireEvent.click(screen.getByText('Undo'));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the role of a custom element rendered through asChild', () => {
    render(
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" asChild><span role="button" tabIndex={0}>Undo</span></Toast.Action>
        </Toast.Root>
      </Toast>,
    );
    expect(screen.getByText('Undo').getAttribute('role')).toBe('button');
  });

  it('keeps the native type of an asChild input and gives a plain element the button role', () => {
    render(
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" asChild><input type="checkbox" aria-label="Do not show again" /></Toast.Action>
          <Toast.Close value="a" asChild><span tabIndex={0}>Close</span></Toast.Close>
        </Toast.Root>
      </Toast>,
    );
    const checkbox = screen.getByLabelText('Do not show again') as HTMLInputElement;
    expect(checkbox.type).toBe('checkbox');
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    const close = screen.getByText('Close');
    expect(close.getAttribute('role')).toBe('button');
    expect(close.hasAttribute('type')).toBe(false);
  });

  it('keeps a required button type on a submit button child', () => {
    render(
      <Toast toasts={toasts}>
        <Toast.Root value="a">
          <Toast.Action value="a" asChild><button type="submit">Undo</button></Toast.Action>
          <Toast.Close value="a" asChild><input type="SUBMIT" value="Close" /></Toast.Close>
        </Toast.Root>
      </Toast>,
    );
    expect(screen.getByText('Undo').getAttribute('type')).toBe('button');
    expect(screen.getByDisplayValue('Close').getAttribute('type')).toBe('button');
  });

  it('leaves the generated input type of other parts to the part', () => {
    const { container } = render(
      <Switch name="newsletter" value="yes">
        <Switch.HiddenInput asChild><input type="hidden" /></Switch.HiddenInput>
      </Switch>,
    );
    expect(container.querySelector('input[name="newsletter"]')?.getAttribute('type')).toBe('checkbox');
  });
});
