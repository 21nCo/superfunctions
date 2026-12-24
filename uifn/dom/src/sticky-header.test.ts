import { describe, expect, it, vi } from 'vitest';
import { createUIFnStickyHeaderAdapterBinding } from './adapter-bindings';

const PROPERTY = '--test-header-size';

function mount(heights: number[] | null) {
  const values = new Map<string, string>();
  const setProperty = vi.fn((name: string, value: string) => void values.set(name, value));
  const cells = (heights ?? []).map((offsetHeight) => ({ offsetHeight }));
  const row = { children: cells };
  const header = heights && { querySelector: () => row };
  const root = {
    style: {
      getPropertyValue: (name: string) => values.get(name) ?? '',
      setProperty,
      removeProperty: (name: string) => void values.delete(name),
    },
  };
  const release = vi.fn();
  const observed: Record<'resize' | 'rowResize' | 'style', () => void> = {
    resize: () => undefined, rowResize: () => undefined, style: () => undefined,
  };
  const bindings: Array<{ destroy(): void }> = [];
  createUIFnStickyHeaderAdapterBinding({ header: 'header', property: PROPERTY })({
    bridge: { getElement: (part: string) => (part === 'header' ? header : null) },
    platform: {
      scope: {
        observeResize: (target: unknown, callback: () => void) => {
          observed[target === row ? 'rowResize' : 'resize'] = callback;
          return release;
        },
        observeMutation: (_target: unknown, callback: () => void) => { observed.style = callback; return release; },
      },
    },
    root,
    add: (binding: { destroy(): void }) => bindings.push(binding),
  } as never);
  return { values, cells, observed, bindings, release, setProperty };
}

describe('sticky header height binding', () => {
  it('publishes the tallest first-row cell and follows its growth', () => {
    const { values, cells, observed } = mount([41, 57]);
    expect(values.get(PROPERTY)).toBe('57px');
    cells[0]!.offsetHeight = 90;
    observed.resize();
    expect(values.get(PROPERTY)).toBe('90px');
  });

  it('follows the first row when it grows inside a header whose own size stays the same', () => {
    const { values, cells, observed } = mount([41]);
    cells[0]!.offsetHeight = 73;
    observed.rowResize();
    expect(values.get(PROPERTY)).toBe('73px');
  });

  it('restores the height when the root style is rewritten, without writing an unchanged value', () => {
    const { values, observed, setProperty } = mount([57]);
    observed.style();
    expect(setProperty).toHaveBeenCalledTimes(1);
    values.clear();
    observed.style();
    expect(values.get(PROPERTY)).toBe('57px');
  });

  it('leaves the property unset without a header or without layout, and removes it on destroy', () => {
    expect(mount(null).bindings).toHaveLength(0);
    expect(mount([0]).values.has(PROPERTY)).toBe(false);
    const { values, bindings, release } = mount([57]);
    bindings[0]!.destroy();
    expect(values.has(PROPERTY)).toBe(false);
    expect(release).toHaveBeenCalledTimes(3);
  });
});
