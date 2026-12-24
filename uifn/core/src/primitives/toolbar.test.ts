import { describe, expect, it } from 'vitest';
import { createToolbarController } from './controllers';
import { createToolbarRuntime } from './toolbar';

describe('toolbar primitive', () => {
  it('tracks orientation navigation and grouping semantics', () => {
    const toolbar = createToolbarRuntime({
      orientation: 'vertical',
      items: [
        { id: 'cut', group: 'edit' },
        { id: 'copy', group: 'edit' },
        { id: 'paste', group: 'edit', disabled: true },
        { id: 'help', group: 'meta' },
      ],
    });

    expect(toolbar.state.focusedItem).toBe('cut');
    const next = toolbar.actions.handleKeyDown('ArrowDown', 'cut');
    expect(next).toBe('copy');
    expect(toolbar.actions.getGroupItems('edit')).toEqual(['cut', 'copy', 'paste']);
  });

  it('rejects invalid configured updates before synchronizing mounted controls', () => {
    const toolbar = createToolbarRuntime({ items: [{ id: 'cut', disabled: true }, { id: 'copy' }] });
    const duplicate = [{ id: 'cut', disabled: true }, { id: 'cut' }];
    expect(() => toolbar.actions.setItems(duplicate)).toThrow(/unique and stable/);
    expect(() => toolbar.update({ items: duplicate })).toThrow(/unique and stable/);

    toolbar.actions.syncMountedItems([{ id: 'cut', part: 'button' }, { id: 'copy', part: 'link' }]);
    expect(toolbar.getTabStop('button')).toBeNull();
    expect(toolbar.getTabStop('link')).toBe('copy');
    expect(toolbar.state).not.toHaveProperty('tabStop');
    expect(toolbar.getState()).not.toHaveProperty('mountedItemCount');
    expect(toolbar.getState()).not.toHaveProperty('tabStopPart');
  });

  it('notifies mounted buttons when a configured item is re-enabled without a remount', () => {
    const toolbar = createToolbarController({ items: [{ id: 'cut', disabled: true }, { id: 'copy' }] }, { scopeId: 'toolbar' });
    // A mounted button reports the disabled state it rendered from the configured flag.
    toolbar.actions.syncMountedItems([{ id: 'cut', part: 'button', disabled: true }, { id: 'copy', part: 'button' }]);
    expect(toolbar.parts.button.getProps('cut').aria?.disabled).toBe(true);
    const notified: unknown[] = [];
    toolbar.subscribe((state) => notified.push(state), { emitInitial: false });

    toolbar.update({ items: [{ id: 'cut' }, { id: 'copy' }] });
    expect(notified).toHaveLength(1);
    expect(toolbar.parts.button.getProps('cut').aria?.disabled).toBeUndefined();
  });

  it('sends no notification when disabled configured items only change order', () => {
    const cut = { id: 'cut', disabled: true };
    const paste = { id: 'paste', disabled: true };
    const copy = { id: 'copy', disabled: false };
    const toolbar = createToolbarController({ items: [cut, paste, copy] }, { scopeId: 'toolbar' });
    toolbar.actions.syncMountedItems([
      { id: 'cut', part: 'button', disabled: true },
      { id: 'paste', part: 'button', disabled: true },
      { id: 'copy', part: 'button', disabled: false },
    ]);
    const notified: unknown[] = [];
    toolbar.subscribe((state) => notified.push(state), { emitInitial: false });

    toolbar.update({ items: [paste, cut, copy] });
    expect(notified).toHaveLength(0);
  });
});
