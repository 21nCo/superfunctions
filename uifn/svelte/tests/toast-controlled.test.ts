import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import ToastListHarness from './fixtures/ToastListHarness.svelte';

afterEach(() => cleanup());

describe('Toast.Viewport toasts', () => {
  it('tracks an assertive toast added after mount', async () => {
    const view = render(ToastListHarness, { toasts: [] });
    await view.rerender({ toasts: [{ id: 'failed', title: 'Could not save', politeness: 'assertive', duration: null }] });
    const root = screen.getByTestId('failed');
    expect(root.getAttribute('role')).toBe('alert');
    expect(root.getAttribute('data-state')).toBe('visible');
  });
});
