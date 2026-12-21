import { beforeEach, describe, expect, it, vi } from 'vitest';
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

const lastCall = <T>(mock: { mock: { calls: T[][] } }) => mock.mock.calls[mock.mock.calls.length - 1][0];
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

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
    } as never);
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 12, crossAxis: 3 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 20 });
    expect(lastCall(floating.shift)).toMatchObject({ padding: 20 });
    bindings.forEach((binding) => binding.destroy());
  });

  it.each(primitives)('%s applies the documented defaults: side offset 5, align offset 0, padding 8', async (_name, create) => {
    const controller = create({ defaultOpen: true } as never);
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 5, crossAxis: 0 });
    expect(lastCall(floating.flip)).toMatchObject({ padding: 8 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('keeps an explicit zero offset instead of falling back to the default', async () => {
    const controller = createPopoverController({ defaultOpen: true, sideOffset: 0 });
    const { bindings } = bind(controller);
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 0, crossAxis: 0 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('applies the offset the controller holds when it opens later', async () => {
    const controller = createPopoverController({ sideOffset: 9 });
    const { bindings } = bind(controller);
    expect(floating.offset).not.toHaveBeenCalled();

    controller.actions.setOpen(true, 'open-programmatic');
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 9, crossAxis: 0 });
    bindings.forEach((binding) => binding.destroy());
  });

  it('recomputes the position when a live offset changes while open', async () => {
    const controller = createPopoverController({ defaultOpen: true });
    let sideOffset = 4;
    const binding = createUIFnOverlayDomBinding({
      platform: fakePlatform() as never,
      controller: controller as never,
      content: fakeElement(),
      trigger: fakeElement(),
      positioner: fakeElement(),
      portalManagedExternally: true,
      sideOffset: () => sideOffset,
    });
    await flush();
    expect(lastCall(floating.offset)).toEqual({ mainAxis: 4, crossAxis: 0 });

    sideOffset = 16;
    binding.update();
    await flush();

    expect(lastCall(floating.offset)).toEqual({ mainAxis: 16, crossAxis: 0 });
    binding.destroy();
  });
});
