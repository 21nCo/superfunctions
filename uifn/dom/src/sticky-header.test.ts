import { describe, expect, it, vi } from 'vitest';
import { createUIFnStickyHeaderAdapterBinding } from './adapter-bindings';

const PROPERTY = '--test-header-size';

function mount(heights: number[] | null) {
  const values = new Map<string, string>();
  const setProperty = vi.fn((name: string, value: string) => void values.set(name, value));
  const cells = (heights ?? []).map((offsetHeight) => ({ offsetHeight }));
  const row = { children: cells, contains: (target: unknown) => target === 'header control' };
  const header = heights && { querySelector: () => row };
  const scrollBy = vi.fn();
  const root = {
    clientTop: 1,
    contains: (target: unknown) => target !== 'outside',
    getBoundingClientRect: () => ({ top: 100 }),
    scrollBy,
    style: {
      getPropertyValue: (name: string) => values.get(name) ?? '',
      setProperty,
      removeProperty: (name: string) => void values.delete(name),
    },
  };
  const release = vi.fn();
  const focus = {
    modality: { focusVisible: true },
    padding: '80px',
    listener: undefined as ((event: { target: unknown }) => void) | undefined,
    frames: new Set<() => void>(),
    to(target: unknown) { focus.listener?.({ target }); },
    paint() { const frames = [...focus.frames]; focus.frames.clear(); frames.forEach((frame) => frame()); },
  };
  const observed: Record<'resize' | 'rowResize' | 'style', () => void> = {
    resize: () => undefined, rowResize: () => undefined, style: () => undefined,
  };
  const bindings: Array<{ destroy(): void }> = [];
  createUIFnStickyHeaderAdapterBinding({ header: 'header', property: PROPERTY })({
    bridge: { getElement: (part: string) => (part === 'header' ? header : null) },
    platform: {
      modality: focus.modality,
      scope: {
        window: { getComputedStyle: () => ({ scrollPaddingTop: focus.padding }) },
        on: (_type: string, listener: (event: { target: unknown }) => void) => {
          focus.listener = listener;
          return () => { focus.listener = undefined; };
        },
        requestAnimationFrame: (frame: () => void) => {
          focus.frames.add(frame);
          return () => void focus.frames.delete(frame);
        },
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
  return { root, values, cells, observed, bindings, release, setProperty, focus, scrollBy };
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

  const control = (top: number) => ({ getBoundingClientRect: () => ({ top }) });

  it('scrolls keyboard focus clear of the header after native focus scrolling', () => {
    const { focus, scrollBy } = mount([76]);
    focus.to(control(163));
    expect(scrollBy).not.toHaveBeenCalled();
    focus.paint();
    // The root's 100px top, 1px border and 80px scroll padding put the clear edge at 181px.
    expect(scrollBy.mock.calls).toEqual([[{ top: -18, behavior: 'instant' }]]);
  });

  it('scrolls only for the last of several controls focused within a frame', () => {
    const { focus, scrollBy } = mount([76]);
    focus.to(control(100));
    focus.to(control(171));
    focus.paint();
    expect(scrollBy.mock.calls).toEqual([[{ top: -10, behavior: 'instant' }]]);
  });

  it('leaves the scroll position alone when the header covers nothing or the focus is not its concern', () => {
    const { focus, scrollBy } = mount([76]);
    focus.to(control(181));
    focus.paint();
    focus.to('header control');
    focus.to('outside');
    expect(focus.frames.size).toBe(0);
    focus.padding = 'auto';
    focus.to(control(0));
    focus.paint();
    focus.padding = '80px';
    focus.modality.focusVisible = false;
    focus.to(control(163));
    focus.paint();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('leaves the scroll position alone when the scrolling root itself takes focus', () => {
    const { focus, root, scrollBy } = mount([76]);
    focus.to(root);
    focus.paint();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it.each(['header control', 'outside', 'root'])('cancels a waiting scroll when focus moves on to: %s', (next) => {
    const { focus, root, scrollBy } = mount([76]);
    focus.to(control(163));
    focus.to(next === 'root' ? root : next);
    focus.paint();
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it('drops the listener and a pending scroll on destroy', () => {
    const { bindings, focus, scrollBy } = mount([76]);
    focus.to(control(163));
    bindings[0]!.destroy();
    focus.paint();
    expect(focus.listener).toBeUndefined();
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
