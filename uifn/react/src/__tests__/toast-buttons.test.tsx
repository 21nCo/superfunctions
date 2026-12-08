import * as React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Toast } from '../index';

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
});
