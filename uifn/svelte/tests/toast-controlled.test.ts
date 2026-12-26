import { tick } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import ToastListHarness from './fixtures/ToastListHarness.svelte';
import ToastStateListHarness from './fixtures/ToastStateListHarness.svelte';
import { splitSvelteRootProps } from '../lib/internal/compound';

afterEach(() => cleanup());

describe('Toast.Viewport toasts', () => {
  it('tracks an assertive toast added after mount', async () => {
    const view = render(ToastListHarness, { toasts: [] });
    await view.rerender({ toasts: [{ id: 'failed', title: 'Could not save', politeness: 'assertive', duration: null }] });
    const root = screen.getByTestId('failed');
    expect(root.getAttribute('role')).toBe('alert');
    expect(root.getAttribute('data-state')).toBe('visible');
  });

  it('follows a $state list that is changed in place', async () => {
    const view = render(ToastStateListHarness);
    view.component.list.push({ id: 'failed', title: 'Could not save', politeness: 'assertive', duration: null });
    await tick();
    const root = screen.getByTestId('failed');
    expect(root.getAttribute('role')).toBe('alert');
    expect(root.getAttribute('data-state')).toBe('visible');
    view.component.list[0].politeness = 'polite';
    await tick();
    expect(root.getAttribute('role')).toBe('status');
  });

  it('keeps a duration that a list entry inherits', () => {
    class StickyToast {
      id = 'failed';
      get duration() { return null; }
    }
    const { inputs } = splitSvelteRootProps({ toasts: [new StickyToast()] }, ['toasts']);
    expect(inputs.toasts).toEqual([{ id: 'failed', duration: null }]);
  });
});
