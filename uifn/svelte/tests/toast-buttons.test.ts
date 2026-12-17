import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import ToastFormHarness from './fixtures/ToastFormHarness.svelte';

afterEach(() => cleanup());

describe('Toast.Action and Toast.Close', () => {
  it('render plain buttons that do not submit an enclosing form', async () => {
    const onsubmit = vi.fn();
    render(ToastFormHarness, { onsubmit });
    const action = screen.getByText('Undo');
    const close = screen.getByText('Close');
    for (const button of [action, close]) {
      expect(button.tagName).toBe('BUTTON');
      expect(button.getAttribute('type')).toBe('button');
      expect(button.hasAttribute('role')).toBe(false);
    }
    await fireEvent.click(action);
    expect(onsubmit).not.toHaveBeenCalled();
  });
});
