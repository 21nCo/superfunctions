import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHoverCardController } from '@uifn/core/primitives/hover-card';
import { createPopoverController } from '@uifn/core/primitives/popover';
import { createTooltipController } from '@uifn/core/primitives/tooltip';

const floating = vi.hoisted(() => ({
  offset: vi.fn((value: unknown) => ({ name: 'offset', options: value, fn: () => ({}) })),
  flip: vi.fn((value: unknown) => ({ name: 'flip', options: value, fn: () => ({}) })),
  shift: vi.fn((value: unknown) => ({ name: 'shift', options: value, fn: () => ({}) })),
  size: vi.fn((value: unknown) => ({ name: 'size', options: value, fn: () => ({}) })),
  hide: vi.fn((value: unknown) => ({ name: 'hide', options: value, fn: () => ({}) })),
  arrow: vi.fn((value: unknown) => ({ name: 'arrow', options: value, fn: () => ({}) })),
  inline: vi.fn(() => ({ name: 'inline', fn: () => ({}) })),
  computePosition: vi.fn(async (_reference: unknown, _floating: unknown, config: { placement: string; strategy: string }) => ({
    x: 1,
    y: 2,
    placement: config.placement,
    strategy: config.strategy,
    middlewareData: {},
  })),
  autoUpdate: vi.fn((_reference: unknown, _floating: unknown, update: () => void) => {
    update();
    return () => undefined;
  }),
}));

vi.mock('@floating-ui/dom', () => floating);

import { uifnOverlayAdapterBinding, type UIFnAdapterDomBindingContext } from './adapter-bindings';
import { createUIFnOverlayDomBinding } from './overlay';
import type { UIFnPositionerOptions } from './positioning';

function fakeElement(): HTMLElement {
  return {
    style: { setProperty: vi.fn() },
    dataset: {},
    id: 'content',
    textContent: 'Panel',
    ownerDocument: {},
    getRootNode: () => ({ nodeType: 9, getElementById: () => null }),
    getAttribute: (name: string) => (name === 'aria-label' ? 'Panel' : null),
    setAttribute: vi.fn(),
    removeAttribute: vi.fn(),
    hasAttribute: () => true,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  } as unknown as HTMLElement;
}

function fakePlatform() {
  const resource = () => () => undefined;
  return {
    scope: {
      assertAlive: vi.fn(),
      track: vi.fn(resource),
      setTimeout: vi.fn(resource),
      document: { documentElement: { clientWidth: 1024, clientHeight: 768 } },
      window: { getComputedStyle: () => ({ transitionDuration: '0s', animationDuration: '0s' }) },
      environment: {
        trace: vi.fn(),
        now: () => 0,
        error: vi.fn(),
        prefersReducedMotion: () => true,
      },
    },
    layers: { register: vi.fn(() => ({ id: 'layer', update: vi.fn(), addBranch: resource, destroy: vi.fn() })) },
    focusScopes: { register: vi.fn(() => ({ addBranch: resource, destroy: vi.fn() })) },
    modals: { acquire: vi.fn(() => ({ addBranch: resource, destroy: vi.fn() })) },
  };
}

function bind(controller: unknown) {
  const elements: Record<string, HTMLElement> = {
    content: fakeElement(),
    trigger: fakeElement(),
    positioner: fakeElement(),
  };
  const bindings: Array<{ destroy(): void }> = [];
  uifnOverlayAdapterBinding({
    bridge: { getElement: (part: string) => elements[part] ?? null },
    controller,
    platform: fakePlatform(),
    root: fakeElement(),
    portalManagedExternally: true,
    add: (binding: { destroy(): void }) => bindings.push(binding),
  } as unknown as UIFnAdapterDomBindingContext);
  return { bindings };
}

function bindDirectly(controller: unknown, offsets: object = {}, platform = fakePlatform()) {
  return createUIFnOverlayDomBinding({
    platform: platform as never,
    controller: controller as never,
    content: fakeElement(),
    trigger: fakeElement(),
    positioner: fakeElement(),
    portalManagedExternally: true,
    ...offsets,
  });
}

function withState(controller: { getState(): object }, state: object) {
  return { ...controller, getState: () => ({ ...controller.getState(), ...state }) };
}

const lastCall = <T>(mock: { mock: { calls: T[][] } }) => mock.mock.calls[mock.mock.calls.length - 1][0];
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const ids = { scopeId: 'overlay-offsets' };

const primitives = [
  ['popover', createPopoverController],
  ['hover-card', createHoverCardController],
  ['tooltip', createTooltipController],
] as const;

describe('overlay binding reads the offsets from controller state', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(primitives)('%s passes explicit sideOffset, alignOffset and collisionPadding', async (_name, create) => {
    const controller = create({
      defaultOpen: true,
      sideOffset: 12,
      alignOffset: 3,
      collisionPadding: 20,
    } as never, ids);
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 12, crossAxis: 3 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 20 });
    expect(lastCall(floating.shift)).toMatchObject({ padding: 20 });
    bindings.forEach((binding) => binding.destroy());
  });

  it.each(primitives)('%s applies the documented defaults: side offset 5, align offset 0, padding 8', async (_name, create) => {
    const controller = create({ defaultOpen: true } as never, ids);
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 5, crossAxis: 0 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 8 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('keeps an explicit zero offset instead of falling back to the default', async () => {
    const controller = createPopoverController({ defaultOpen: true, sideOffset: 0 }, ids);
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 0, crossAxis: 0 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('applies the offset the controller holds when it opens later', async () => {
    const controller = createPopoverController({ sideOffset: 9 }, ids);
    const { bindings } = bind(controller);
    expect(floating.offset).not.toHaveBeenCalled();

    controller.actions.setOpen(true, 'open-programmatic');
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 9, crossAxis: 0 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('applies an offset that changed while closed when it opens', async () => {
    const props = { sideOffset: 4 };
    const controller = createPopoverController(props, ids);
    const binding = bindDirectly(controller);

    props.sideOffset = 16;
    controller.update({ sideOffset: 16 });
    controller.actions.setOpen(true, 'open-programmatic');
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 16, crossAxis: 0 });
    binding.destroy();
  });

  it('recomputes the position when the controller offset changes while open', async () => {
    const props = { defaultOpen: true, sideOffset: 4 };
    const controller = createPopoverController(props, ids);
    const binding = bindDirectly(controller);
    await flush();
    expect(lastCall(floating.offset)).toEqual({ mainAxis: 4, crossAxis: 0 });

    // Adapters change the live inputs object, then tell the controller.
    props.sideOffset = 16;
    controller.update({ sideOffset: 16 });
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 16, crossAxis: 0 });
    binding.destroy();
  });

  it.each([
    ['positioner', 'placed'],
    ['positioner', 'pending'],
    ['content', 'placed'],
    ['content', 'pending'],
  ] as const)('clears placement flags on retained %s after a %s calculation, then positions again on reopen', async (part, phase) => {
    const attributes = new Map<string, string>();
    const element = Object.assign(fakeElement(), {
      setAttribute: (name: string, value: string) => { attributes.set(name, value); },
      removeAttribute: (name: string) => { attributes.delete(name); },
      toggleAttribute: (name: string, enabled: boolean) => {
        if (enabled) attributes.set(name, '');
        else attributes.delete(name);
        return enabled;
      },
    });
    const placed = {
      x: 1,
      y: 2,
      placement: 'bottom-start',
      strategy: 'absolute',
      middlewareData: {
        referenceHide: { referenceHidden: true },
        escapedHide: { escaped: true },
      },
    };
    let finishPosition!: (result: typeof placed) => void;
    floating.computePosition.mockReturnValueOnce(new Promise((resolve) => { finishPosition = resolve; }));
    const controller = createPopoverController({ defaultOpen: true }, ids);
    const platform = fakePlatform();
    const onPosition = vi.fn();
    const binding = bindDirectly(controller, part === 'positioner'
      ? { positioner: element, onPosition }
      : { positioner: undefined, content: element, onPosition }, platform);

    try {
      const flags = () => ['data-reference-hidden', 'data-escaped'].map((name) => attributes.get(name));
      if (phase === 'placed') {
        finishPosition(placed);
        await flush();
        expect(flags()).toEqual(['', '']);
      }

      controller.actions.setOpen(false, 'close-programmatic');
      expect(flags()).toEqual([undefined, undefined]);
      if (phase === 'pending') finishPosition(placed);
      await flush();
      expect(flags()).toEqual([undefined, undefined]);
      expect(onPosition).toHaveBeenCalledTimes(phase === 'placed' ? 1 : 0);
      expect(platform.scope.environment.error).not.toHaveBeenCalled();

      floating.computePosition.mockResolvedValueOnce(placed);
      controller.actions.setOpen(true, 'open-programmatic');
      expect(flags()).toEqual([undefined, undefined]);
      await flush();
      expect(flags()).toEqual(['', '']);
    } finally {
      binding.destroy();
    }
  });
});

describe('a direct createUIFnOverlayDomBinding call', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(primitives)('%s takes the offsets from the controller without passing options', async (_name, create) => {
    const binding = bindDirectly(create({
      defaultOpen: true,
      sideOffset: 12,
      alignOffset: 3,
      collisionPadding: 20,
    } as never, ids));
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 12, crossAxis: 3 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 20 });
    binding.destroy();
  });

  it.each(primitives)('%s applies the documented defaults: side offset 5, align offset 0, padding 8', async (_name, create) => {
    const binding = bindDirectly(create({ defaultOpen: true } as never, ids));
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 5, crossAxis: 0 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 8 });
    binding.destroy();
  });

  it('lets the controller state win over offsets passed as options', async () => {
    const binding = bindDirectly(
      createPopoverController({ defaultOpen: true, sideOffset: 12 }, ids),
      { sideOffset: 6, alignOffset: 2, collisionPadding: 4 },
    );
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 12, crossAxis: 0 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 8 });
    binding.destroy();
  });

  it('uses the options for a controller whose state has no offsets', async () => {
    const binding = bindDirectly(
      withState(createPopoverController({ defaultOpen: true }, ids), {
        sideOffset: undefined,
        alignOffset: undefined,
        collisionPadding: undefined,
      }),
      { sideOffset: 6, alignOffset: 2, collisionPadding: 4 },
    );
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 6, crossAxis: 2 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 4 });
    binding.destroy();
  });

  it('acquires no resource when the first offset read throws', () => {
    const controller = createPopoverController({ defaultOpen: true }, ids);
    const throwing = {
      ...controller,
      getState: () => Object.defineProperty({ ...controller.getState() }, 'sideOffset', {
        get() { throw new Error('offset read failed'); },
      }),
    };
    const platform = fakePlatform();

    expect(() => bindDirectly(throwing, {}, platform)).toThrow('offset read failed');
    expect(platform.layers.register).not.toHaveBeenCalled();
    expect(platform.scope.track).not.toHaveBeenCalled();
  });
});

it('keeps the public positioner offsets plain numbers', () => {
  type Offsets = Pick<UIFnPositionerOptions, 'sideOffset' | 'alignOffset' | 'collisionPadding'>;
  expectTypeOf<Offsets[keyof Offsets]>().toEqualTypeOf<number | undefined>();
});
