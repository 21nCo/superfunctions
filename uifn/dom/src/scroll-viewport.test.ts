import { createScrollAreaController, type ScrollAreaProps } from '@uifn/core/primitives/scroll-area';
import { describe, expect, it, vi } from 'vitest';
import { createUIFnScrollViewportAdapterBinding } from './adapter-bindings';

interface TestElement {
  nodeType: number;
  children: TestElement[];
  querySelectorAll(): TestElement[];
}

function element(): TestElement {
  return {
    nodeType: 1,
    children: [],
    querySelectorAll() {
      return this.children.flatMap((child) => [child, ...child.querySelectorAll()]);
    },
  };
}

function mount(
  props: ScrollAreaProps = {},
  overflow: { overflowX: string; overflowY: string; direction?: string } = { overflowX: 'auto', overflowY: 'auto' },
  controller = createScrollAreaController(props, { scopeId: 'scroll-viewport' }),
) {
  const listeners = new Map<string, () => void>();
  const child = element();
  const viewport = {
    ...element(),
    clientHeight: 100, clientWidth: 200, scrollHeight: 400, scrollWidth: 800, scrollTop: 0, scrollLeft: 0,
    children: [child],
    addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
    removeEventListener: (type: string) => void listeners.delete(type),
    // A browser reports the new position in a scroll event, rounded to device pixels.
    scrollTo: vi.fn(({ top, left }: ScrollToOptions) => {
      if (top !== undefined) viewport.scrollTop = Math.round(top);
      if (left !== undefined) viewport.scrollLeft = Math.round(left);
      listeners.get('scroll')?.();
    }),
  };
  const root = {
    ...element(), children: [viewport], getRootNode: () => ({}),
    hasAttribute: () => false, removeAttribute: vi.fn(), toggleAttribute: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const bar = {};
  const resize = new Map<unknown, () => void>();
  const frames = new Set<() => void>();
  const timers = new Set<() => void>();
  let mutate = (_records: Array<Partial<MutationRecord>>): void => undefined;
  let mutationOptions: MutationObserverInit;
  let keydown: ((event: unknown) => void) | undefined;
  const queue = (set: Set<() => void>) => (callback: () => void) => {
    set.add(callback);
    return () => void set.delete(callback);
  };
  const flush = (set: Set<() => void>) => { const due = [...set]; set.clear(); due.forEach((callback) => callback()); };
  const bindings: Array<{ destroy(): void }> = [];
  createUIFnScrollViewportAdapterBinding({ viewport: 'viewport', scrollbar: 'scrollbar' })({
    bridge: {
      getElement: (part: string) => (part === 'viewport' ? viewport : null),
      getElementEntries: () => [{ value: 'vertical', element: bar }],
    },
    controller,
    platform: {
      scope: {
        document: { head: {} },
        window: {
          getComputedStyle: () => ({ direction: props.dir ?? 'ltr', ...overflow }),
          addEventListener: vi.fn(), removeEventListener: vi.fn(),
          ResizeObserver: class {
            constructor(private readonly callback: () => void) {}
            observe(target: unknown) { resize.set(target, this.callback); }
            unobserve(target: unknown) { resize.delete(target); }
            disconnect() { resize.clear(); }
          },
        },
        requestAnimationFrame: queue(frames),
        setTimeout: queue(timers),
        track: (_kind: string, cleanup: () => void) => cleanup,
        on: (_type: string, listener: (event: unknown) => void) => { keydown = listener; return () => { keydown = undefined; }; },
        observeMutation: (target: unknown, callback: typeof mutate, options: MutationObserverInit) => {
          if (target !== root) return () => undefined;
          mutate = callback;
          mutationOptions = options;
          return () => { mutate = () => undefined; };
        },
      },
    },
    root,
    add: (binding: { destroy(): void }) => bindings.push(binding),
  } as never);
  return {
    controller, viewport, root, child, bar, resize, listeners, frames, timers, bindings,
    paint: () => flush(frames),
    wait: () => flush(timers),
    mutate: (type: 'childList' | 'attributes', addedNodes: unknown[] = [], removedNodes: unknown[] = []) => {
      if (mutationOptions[type]) mutate([{ type, addedNodes, removedNodes } as unknown as MutationRecord]);
    },
    scroll(position: Partial<Record<'scrollTop' | 'scrollLeft', number>>) {
      Object.assign(viewport, position);
      listeners.get('scroll')?.();
    },
    press(key: string, target: unknown = bar, modifiers = {}) {
      const event = { key, target, preventDefault: vi.fn(), ...modifiers };
      keydown?.(event);
      return event.preventDefault.mock.calls.length;
    },
  };
}

describe('scroll viewport binding', () => {
  it('sizes both bars from the viewport and follows its own and its content\'s size', () => {
    const { controller, viewport, child, resize, paint } = mount();
    expect(controller.getState()).toMatchObject({
      vertical: { visible: true, thumbSizePercent: 25 },
      horizontal: { visible: true, thumbSizePercent: 25 },
      cornerVisible: true,
    });
    viewport.clientHeight = 200;
    resize.get(viewport)!();
    paint();
    expect(controller.getState().vertical.thumbSizePercent).toBe(50);
    viewport.scrollHeight = 200;
    resize.get(child)!();
    paint();
    expect(controller.getState().vertical.visible).toBe(false);
  });

  it('measures content that is added or rewritten, and watches a new child', () => {
    const { controller, viewport, child, resize, mutate, paint } = mount();
    const added = element();
    viewport.children = [added];
    viewport.scrollHeight = 1000;
    mutate('childList', [added], [child]);
    paint();
    expect(controller.getState().vertical.thumbSizePercent).toBe(10);
    expect(resize.has(added)).toBe(true);
    expect(resize.has(child)).toBe(false);
  });

  it('measures overflow created by a descendant attribute change without a resize event', () => {
    const { controller, viewport, child, resize, mutate, paint } = mount();
    viewport.scrollWidth = viewport.clientWidth;
    resize.get(viewport)!();
    paint();
    expect(controller.getState().horizontal.visible).toBe(false);
    viewport.scrollWidth = 800;
    mutate('attributes');
    paint();
    expect(controller.getState().horizontal).toMatchObject({ visible: true, thumbSizePercent: 25 });
    expect(resize.has(child)).toBe(true);
  });

  it('measures a nested element that grows without resizing the content wrapper', () => {
    const { controller, viewport, child, resize, mutate, paint } = mount();
    const image = element();
    child.children.push(image);
    mutate('childList', [image]);
    viewport.scrollWidth = viewport.clientWidth;
    paint();
    expect(controller.getState().horizontal.visible).toBe(false);
    viewport.scrollWidth = 800;
    resize.get(image)!();
    paint();
    expect(controller.getState().horizontal.thumbSizePercent).toBe(25);
  });

  it('reads the offset of an equally sized replacement viewport before its first scroll', () => {
    const previous = mount();
    previous.scroll({ scrollTop: 150, scrollLeft: 300 });
    previous.bindings[0]!.destroy();
    const { controller, viewport } = mount({}, undefined, previous.controller);
    expect(controller.getState().viewport).toMatchObject({ scrollTop: 0, scrollLeft: 0 });
    expect(viewport.scrollTo).not.toHaveBeenCalled();
    controller.actions.handleKeyDown('vertical', 'ArrowDown');
    expect(viewport.scrollTop).toBe(40);
  });

  it.each(['hidden', 'clip', 'visible'])('shows no bar for an axis that cannot scroll (%s)', (overflowX) => {
    const { controller } = mount({}, { overflowX, overflowY: 'auto' });
    expect(controller.getState()).toMatchObject({ vertical: { visible: true }, horizontal: { visible: false }, cornerVisible: false });
  });

  it('moves the thumbs with the viewport and rests once scrolling stops', () => {
    const { controller, viewport, scroll, wait } = mount();
    scroll({ scrollTop: 150, scrollLeft: 300 });
    expect(controller.getState()).toMatchObject({
      status: 'scrolling', vertical: { thumbPositionPercent: 50 }, horizontal: { thumbPositionPercent: 50 },
    });
    expect(viewport.scrollTo).not.toHaveBeenCalled();
    wait();
    expect(controller.getState().status).toBe('idle');
  });

  it('scrolls the viewport when a thumb is dragged, and leaves the other axis alone', () => {
    const { controller, viewport, timers } = mount();
    controller.actions.dragVerticalThumb(33.4);
    expect(viewport.scrollTo.mock.calls).toEqual([[{ top: expect.closeTo(100.2, 5), behavior: 'instant' }]]);
    // The rounded echo neither ends the drag nor moves the thumb away from the pointer.
    expect(controller.getState()).toMatchObject({ status: 'dragging', vertical: { thumbPositionPercent: 33.4 } });
    expect(timers.size).toBe(0);
    controller.actions.dragHorizontalThumb(100);
    expect(viewport.scrollTo).toHaveBeenLastCalledWith({ left: 600, behavior: 'instant' });
    expect(viewport.scrollTop).toBe(100);
  });

  it('scrolls by the scrollbar keys and rests afterwards', () => {
    const { controller, viewport, wait } = mount();
    controller.actions.handleKeyDown('vertical', 'End');
    expect(viewport.scrollTop).toBe(300);
    wait();
    expect(controller.getState().status).toBe('idle');
  });

  it.each([{ dir: 'rtl' as const }, {}])('signs the horizontal position for an RTL viewport with inputs %j', (props) => {
    const { controller, viewport, scroll } = mount(props, { overflowX: 'auto', overflowY: 'auto', direction: 'rtl' });
    controller.actions.dragHorizontalThumb(50);
    expect(viewport.scrollLeft).toBe(-300);
    scroll({ scrollLeft: -600 });
    expect(controller.getState().horizontal.thumbPositionPercent).toBe(100);
  });

  it.each([
    { dir: 'ltr', direction: 'rtl', sign: -1 },
    { dir: 'rtl', direction: 'ltr', sign: 1 },
  ] as const)('follows and moves a $direction viewport with explicit $dir controls', ({ dir, direction, sign }) => {
    const { controller, viewport, scroll } = mount({ dir }, { overflowX: 'auto', overflowY: 'auto', direction });

    scroll({ scrollLeft: sign * 150 });
    expect(controller.getState()).toMatchObject({
      dir, status: 'scrolling', horizontal: { thumbPositionPercent: 25 },
    });
    controller.actions.dragHorizontalThumb(50);
    expect(viewport.scrollLeft).toBe(sign * 300);
    expect(controller.getState().horizontal.thumbPositionPercent).toBe(50);
  });

  it('reads the position again after the direction changes', () => {
    const { controller, viewport, scroll, paint } = mount({ dir: 'ltr' });
    scroll({ scrollLeft: 300 });
    controller.update({ dir: 'rtl' });
    viewport.scrollLeft = 0;
    paint();
    expect(controller.getState().horizontal.thumbPositionPercent).toBe(0);
  });

  it('keeps the page still while a scrollbar handles its key', () => {
    const { press } = mount();
    expect(press('ArrowDown')).toBe(1);
    expect(press('Tab')).toBe(0);
    expect(press('ArrowDown', {})).toBe(0);
    expect(press('ArrowDown', undefined, { metaKey: true })).toBe(0);
  });

  it('releases everything on destroy', () => {
    const { controller, viewport, root, bindings, resize, listeners, frames, timers, scroll, mutate, press } = mount();
    scroll({ scrollTop: 50 });
    mutate('attributes');
    bindings[0]!.destroy();
    expect([resize.size, listeners.size, frames.size, timers.size]).toEqual([0, 0, 0, 0]);
    expect(root.addEventListener.mock.calls.map(([type]) => type)).toEqual(['transitionend', 'animationend', 'pointerdown', 'wheel']);
    expect(root.removeEventListener.mock.calls.map(([type, listener]) => [type, listener])).toEqual(
      root.addEventListener.mock.calls.map(([type, listener]) => [type, listener]),
    );
    controller.actions.dragVerticalThumb(100);
    expect(viewport.scrollTo).not.toHaveBeenCalled();
    expect(press('ArrowDown')).toBe(0);
  });
});
