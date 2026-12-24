import { describe, expect, it } from 'vitest';
import { createScrollAreaController } from '../index';

type Axis = 'vertical' | 'horizontal';
type Dir = 'ltr' | 'rtl';

const CLIENT = 100;

function createArea(dir: Dir, sizePercent: number) {
  const scrollSize = (CLIENT / sizePercent) * 100;
  const controller = createScrollAreaController({ dir }, { generateId: () => 'scroll-thumb' });
  controller.actions.setViewportMetrics({
    scrollHeight: scrollSize,
    clientHeight: CLIENT,
    scrollWidth: scrollSize,
    clientWidth: CLIENT,
  });
  return { controller, max: scrollSize - CLIENT };
}

/** Thumb edges in percent of the track, measured from the physical top or left of the track. */
function thumbEdges(controller: ReturnType<typeof createArea>['controller'], axis: Axis, dir: Dir) {
  const style = controller.parts.thumb.getProps(axis).style as Record<string, string>;
  const size = Number.parseFloat((axis === 'vertical' ? style.height : style.width) ?? '');
  const match = /^translate([XY])\((-?[\d.]+)%\)$/.exec(style.transform ?? '');
  expect(match?.[1]).toBe(axis === 'vertical' ? 'Y' : 'X');
  // The untranslated thumb sits at the inline start, which is the right edge of a horizontal RTL track.
  const origin = axis === 'horizontal' && dir === 'rtl' ? 100 - size : 0;
  const start = origin + (Number(match?.[2]) * size) / 100;
  return { size, start, end: start + size };
}

const layouts = (['ltr', 'rtl'] as const).flatMap((dir) =>
  (['vertical', 'horizontal'] as const).flatMap((axis) => [25, 50].map((size) => ({ dir, axis, size })))
);

describe('scroll-area thumb travel', () => {
  it.each(layouts)('spans the $axis track in $dir with a $size% thumb', ({ dir, axis, size }) => {
    const { controller, max } = createArea(dir, size);
    const inverted = axis === 'horizontal' && dir === 'rtl';
    for (const fraction of [0, 0.5, 1]) {
      const offset = fraction * max;
      controller.actions.onViewportScroll(axis === 'vertical' ? { top: offset } : { left: inverted ? -offset : offset });
      const edges = thumbEdges(controller, axis, dir);
      const start = (inverted ? 1 - fraction : fraction) * (100 - size);
      expect(edges.size).toBeCloseTo(size);
      expect(edges.start).toBeCloseTo(start);
      expect(edges.end).toBeCloseTo(start + size);
      expect(controller.parts.scrollbar.getProps(axis).aria?.valuenow).toBe(fraction * 100);
    }
    controller.destroy();
  });

  it('stores negative RTL offsets as the distance from the inline start', () => {
    const { controller, max } = createArea('rtl', 25);
    controller.actions.setViewportMetrics({ scrollLeft: -max });
    expect(controller.state.viewport.scrollLeft).toBe(max);
    controller.actions.setViewportMetrics({ clientHeight: CLIENT });
    expect(controller.state.viewport.scrollLeft).toBe(max);
    controller.actions.scrollTo({ left: -max / 2 });
    expect(controller.state.horizontal.thumbPositionPercent).toBe(50);
    controller.destroy();
  });

  it('still clamps negative LTR offsets to the start', () => {
    const { controller } = createArea('ltr', 25);
    controller.actions.onViewportScroll({ left: -50 });
    expect(controller.state.viewport.scrollLeft).toBe(0);
    controller.destroy();
  });

  it.each(['PageUp', 'ArrowRight'])('keeps %s at the RTL inline start', (key) => {
    const { controller } = createArea('rtl', 25);
    controller.actions.handleKeyDown('horizontal', key);
    expect(controller.state.viewport.scrollLeft).toBe(0);
    controller.destroy();
  });

  it.each([
    { dir: 'ltr', axis: 'horizontal', forward: 'ArrowRight', back: 'ArrowLeft', towardEnd: 1 },
    { dir: 'rtl', axis: 'horizontal', forward: 'ArrowLeft', back: 'ArrowRight', towardEnd: -1 },
    { dir: 'rtl', axis: 'vertical', forward: 'ArrowDown', back: 'ArrowUp', towardEnd: 1 },
  ] as const)('moves the $axis thumb in $dir the way $forward and $back point', ({ dir, axis, forward, back, towardEnd }) => {
    const { controller } = createArea(dir, 25);
    const initial = thumbEdges(controller, axis, dir).start;
    controller.actions.handleKeyDown(axis, forward);
    expect(Math.sign(thumbEdges(controller, axis, dir).start - initial)).toBe(towardEnd);
    controller.actions.handleKeyDown(axis, back);
    expect(thumbEdges(controller, axis, dir).start).toBeCloseTo(initial);
    controller.destroy();
  });

  it.each([{ dir: 'ltr' }, { dir: 'rtl' }, { dir: undefined }] as const)('renders dir=$dir on the root only when it is set', ({ dir }) => {
    const controller = createScrollAreaController({ dir }, { generateId: () => 'scroll-dir' });
    const attributes = controller.parts.root.getProps().attributes ?? {};
    expect(attributes.dir).toBe(dir);
    expect('dir' in attributes).toBe(dir !== undefined);
    controller.destroy();
  });

  it.each([
    { from: 'ltr', to: 'rtl' },
    { from: 'rtl', to: 'ltr' },
  ] as const)('keeps the root, thumb, offsets and keys in one direction when dir changes from $from to $to and back', ({ from, to }) => {
    // Framework adapters pass live inputs and call update() after they change.
    const inputs: { dir: Dir } = { dir: from };
    const controller = createScrollAreaController(inputs, { generateId: () => 'scroll-live-dir' });
    controller.actions.setViewportMetrics({ scrollWidth: 400, clientWidth: CLIENT });
    controller.actions.scrollTo({ left: 300 });
    const expectDirection = (dir: Dir) => {
      const sign = dir === 'rtl' ? -1 : 1;
      expect(controller.parts.root.getProps().attributes?.dir).toBe(dir);
      expect(controller.state.dir).toBe(dir);
      expect(controller.state.viewport.scrollLeft).toBe(300);
      expect(thumbEdges(controller, 'horizontal', dir).start).toBeCloseTo(dir === 'rtl' ? 0 : 75);
      controller.actions.onViewportScroll({ left: sign * 150 });
      expect(thumbEdges(controller, 'horizontal', dir).start).toBeCloseTo(37.5);
      controller.actions.handleKeyDown('horizontal', 'ArrowRight');
      expect(controller.state.viewport.scrollLeft).toBe(150 + sign * 40);
      controller.actions.scrollTo({ left: sign * 300 });
    };
    expectDirection(from);
    for (const next of [to, from]) {
      inputs.dir = next;
      // Until update() runs, the attribute stays with the direction the thumb still uses.
      expect(controller.parts.root.getProps().attributes?.dir).toBe(controller.state.dir);
      controller.update({ dir: next });
      expectDirection(next);
    }
    controller.destroy();
  });

  it.each(['ltr', 'rtl'] as const)('stays in %s when dir is removed, as the browser may still lay it out that way', (dir) => {
    const { controller, max } = createArea(dir, 25);
    const sign = dir === 'rtl' ? -1 : 1;
    controller.update({ dir: undefined });
    expect(controller.state.dir).toBe(dir);
    expect(controller.parts.root.getProps().attributes?.dir).toBe(dir);
    controller.actions.onViewportScroll({ left: sign * max });
    expect(controller.state.viewport.scrollLeft).toBe(max);
    expect(thumbEdges(controller, 'horizontal', dir).start).toBeCloseTo(dir === 'rtl' ? 0 : 75);
    controller.destroy();
  });

  it('notifies subscribers when a dir that was never set becomes ltr', () => {
    const controller = createScrollAreaController({}, { generateId: () => 'scroll-explicit-dir' });
    // The Svelte bridge drops an input that equals the state, so an unset dir must not read as ltr.
    expect('dir' in controller.state).toBe(false);
    const seen: unknown[] = [];
    controller.subscribe(() => seen.push(controller.parts.root.getProps().attributes?.dir), { emitInitial: false });
    controller.update({ dir: 'ltr' });
    controller.update({ ariaLabel: 'Files' });
    expect(seen).toEqual(['ltr']);
    controller.destroy();
  });
});
