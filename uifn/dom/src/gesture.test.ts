import { createScrollAreaController } from '@uifn/core/primitives';
import { describe, expect, it, vi } from 'vitest';
import type { UIFnDomScope } from './scope';
import { createUIFnRangeGestureDomBinding } from './gesture';

describe('range gesture DOM binding', () => {
  it('refreshes touch-action when a live controller changes orientation', () => {
    const style = { touchAction: '' };
    const element = {
      style,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getBoundingClientRect: () => ({
        left: 0,
        top: 0,
        width: 100,
        height: 100,
      }),
    } as unknown as HTMLElement;
    const cleanups: Array<() => void> = [];
    const scope = {
      assertAlive: vi.fn(),
      track: vi.fn((_kind, cleanup?: () => void) => {
        const release = cleanup ?? (() => undefined);
        cleanups.push(release);
        return release;
      }),
      environment: { now: () => 0 },
    } as unknown as UIFnDomScope;
    let state = { orientation: 'horizontal' };
    const subscribers = new Set<() => void>();
    const binding = createUIFnRangeGestureDomBinding({
      scope,
      primitive: 'Carousel',
      element,
      controller: {
        actions: {},
        getState: () => state,
        subscribe(subscriber) {
          subscribers.add(subscriber);
          return () => subscribers.delete(subscriber);
        },
      },
    });

    expect(style.touchAction).toBe('pan-y');
    state = { orientation: 'vertical' };
    subscribers.forEach((subscriber) => subscriber());
    expect(style.touchAction).toBe('pan-x');

    binding.destroy();
    expect(style.touchAction).toBe('');
    expect(subscribers.size).toBe(0);
    expect(cleanups).toHaveLength(1);
  });
});

describe('scroll-area thumb drag', () => {
  const TRACK_START = 30;
  const TRACK_SIZE = 200;
  type Axis = 'vertical' | 'horizontal';
  type Listener = (event: unknown) => void;

  /** Binds a real scroll area to a thumb whose rectangle follows the rendered style, starting mid-track. */
  function mountThumb({ dir, axis, size }: { dir: 'ltr' | 'rtl'; axis: Axis; size: number }) {
    const controller = createScrollAreaController({ dir }, { generateId: () => 'scroll-drag' });
    const scrollSize = 10_000 / size;
    const max = scrollSize - 100;
    controller.actions.setViewportMetrics({
      scrollHeight: scrollSize, clientHeight: 100, scrollTop: max / 2,
      scrollWidth: scrollSize, clientWidth: 100, scrollLeft: max / 2,
    });
    const thumbSize = TRACK_SIZE * size / 100;
    const thumbStart = () => {
      const { transform = '' } = controller.parts.thumb.getProps(axis).style as Record<string, string>;
      const translate = Number.parseFloat(transform.slice('translateX('.length)) / 100 * thumbSize;
      const anchor = axis === 'horizontal' && dir === 'rtl' ? TRACK_SIZE - thumbSize : 0;
      return TRACK_START + anchor + translate;
    };
    const listeners = new Map<string, Set<Listener>>();
    const listen = (type: string, listener: Listener) => {
      const registered = listeners.get(type) ?? new Set();
      listeners.set(type, registered.add(listener));
      return () => registered.delete(listener);
    };
    const element = {
      style: {},
      addEventListener: listen,
      removeEventListener: (type: string, listener: Listener) => listeners.get(type)?.delete(listener),
      getBoundingClientRect: () => axis === 'vertical'
        ? { left: 0, top: thumbStart(), width: 10, height: thumbSize }
        : { left: thumbStart(), top: 0, width: thumbSize, height: 10 },
    } as unknown as HTMLElement;
    const scope = {
      assertAlive: () => undefined,
      track: (_kind: string, cleanup: () => void) => cleanup,
      on: listen,
      environment: { now: () => 0 },
    } as unknown as UIFnDomScope;
    const binding = createUIFnRangeGestureDomBinding({ scope, primitive: 'ScrollArea', element, value: axis, controller });
    const point = (type: string, coordinate: number, pointerId = 1) => {
      const [clientX, clientY] = axis === 'vertical' ? [5, coordinate] : [coordinate, 5];
      [...listeners.get(type) ?? []].forEach((listener) => listener({ type, pointerId, button: 0, pointerType: 'mouse', clientX, clientY }));
    };
    return { controller, binding, point, thumbStart, thumbSize, position: () => controller.state[axis].thumbPositionPercent };
  }

  const layouts = (['ltr', 'rtl'] as const).flatMap((dir) =>
    (['vertical', 'horizontal'] as const).flatMap((axis) => [25, 50].map((size) => ({ dir, axis, size }))));

  it.each(layouts)('keeps the grabbed point of a $size% $axis thumb under the pointer in $dir', ({ dir, axis, size }) => {
    const { controller, binding, point, thumbStart, thumbSize, position } = mountThumb({ dir, axis, size });
    const grabOffset = thumbSize * 0.6;
    const grab = thumbStart() + grabOffset;
    point('pointerdown', grab);
    expect(position()).toBeCloseTo(50);
    for (let still = 0; still < 3; still += 1) {
      point('pointermove', grab);
      expect(position()).toBeCloseTo(50);
    }
    for (const moved of [-10, -35, 20, 45, 5]) {
      point('pointermove', grab + moved);
      expect(thumbStart() + grabOffset).toBeCloseTo(grab + moved);
    }
    // Past an end the thumb waits there, then meets the pointer at the same point again.
    point('pointermove', grab - TRACK_SIZE);
    expect(thumbStart()).toBeCloseTo(TRACK_START);
    point('pointermove', grab + TRACK_SIZE);
    expect(thumbStart() + thumbSize).toBeCloseTo(TRACK_START + TRACK_SIZE);
    point('pointermove', grab - 15);
    expect(thumbStart() + grabOffset).toBeCloseTo(grab - 15);
    expect(controller.state.status).toBe('dragging');
    point('pointerup', grab - 15);
    expect(controller.state.status).toBe('idle');
    expect(thumbStart() + grabOffset).toBeCloseTo(grab - 15);
    binding.destroy();
    controller.destroy();
  });

  it('moves the thumb left and scrolls toward the inline end when an RTL pointer moves left', () => {
    const { controller, binding, point, thumbStart, position } = mountThumb({ dir: 'rtl', axis: 'horizontal', size: 25 });
    const initial = thumbStart();
    point('pointerdown', initial + 10);
    point('pointermove', initial - 20);
    expect(thumbStart()).toBeCloseTo(initial - 30);
    expect(position()).toBeCloseTo(70);
    binding.destroy();
    controller.destroy();
  });

  it('follows the latest pointer when a second one grabs the thumb', () => {
    const { controller, binding, point, thumbStart } = mountThumb({ dir: 'ltr', axis: 'vertical', size: 25 });
    const initial = thumbStart();
    point('pointerdown', initial + 10, 1);
    point('pointerdown', initial + 40, 2);
    point('pointermove', initial - 60, 1);
    point('pointerup', initial - 60, 1);
    expect(thumbStart()).toBeCloseTo(initial);
    expect(controller.state.status).toBe('dragging');
    point('pointermove', initial + 60, 2);
    expect(thumbStart()).toBeCloseTo(initial + 20);
    binding.destroy();
    expect(controller.state.status).toBe('idle');
    controller.destroy();
  });
});
