// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMenuController } from '@uifn/core';
import type { UIFnEnvironmentWarning } from '@uifn/core/environment';
import { isUIFnError } from '@uifn/core/errors';

const overlayOptions = vi.hoisted(() => [] as Array<{ trigger: () => HTMLElement | null }>);
vi.mock('./overlay', () => ({
  createUIFnOverlayDomBinding: (options: { trigger: () => HTMLElement | null }) => {
    overlayOptions.push(options);
    return { update: () => undefined, destroy: () => undefined };
  },
}));

const { uifnTourOverlayAdapterBinding } = await import('./adapter-bindings');
const { createUIFnDismissableLayerStack } = await import('./layers');
const { createUIFnMenuDomBinding } = await import('./navigation');
const { createUIFnDomPlatform } = await import('./platform');
const { createUIFnPortal, resolveUIFnPortalTarget, UIFN_PORTAL_CONTAINER_CAPABILITY } = await import('./portal');
const { createUIFnDomScope } = await import('./scope');

const malformedSelectors = ['[data-x="', ':::'];

afterEach(() => {
  overlayOptions.length = 0;
  document.body.replaceChildren();
});

describe('malformed caller selectors', () => {
  it.each(malformedSelectors)('tour anchor %s resolves to no target', (selector) => {
    const content = document.createElement('div');
    document.body.append(content);
    const parts: Record<string, HTMLElement> = { content };
    uifnTourOverlayAdapterBinding({
      bridge: { getElement: (part: string) => parts[part] ?? null },
      controller: { getState: () => ({ currentStep: { target: selector } }) },
      platform: {},
      add: () => undefined,
    } as never);
    expect(overlayOptions).toHaveLength(1);
    expect(overlayOptions[0]!.trigger()).toBeNull();
  });

  it('still resolves a valid tour anchor', () => {
    const content = document.createElement('div');
    const anchor = document.createElement('button');
    anchor.setAttribute('data-tour', 'first');
    document.body.append(content, anchor);
    uifnTourOverlayAdapterBinding({
      bridge: { getElement: (part: string) => (part === 'content' ? content : null) },
      controller: { getState: () => ({ currentStep: { target: '[data-tour="first"]' } }) },
      platform: {},
      add: () => undefined,
    } as never);
    expect(overlayOptions[0]!.trigger()).toBe(anchor);
  });

  it.each(malformedSelectors)('portal target %s falls back to the body of a bare root', (selector) => {
    expect(resolveUIFnPortalTarget(document, selector)).toBe(document.body);
  });

  it.each(malformedSelectors)('portal target %s falls back to the default container with one warning', (selector) => {
    const defaultContainer = document.createElement('div');
    const node = document.createElement('div');
    document.body.append(defaultContainer, node);
    const warnings: UIFnEnvironmentWarning[] = [];
    const scope = createUIFnDomScope({
      root: document,
      environment: {
        mode: 'development',
        warn: (warning) => warnings.push(warning),
        capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: defaultContainer },
      },
    });

    const portal = createUIFnPortal(scope, { id: 'example-portal', node, target: selector });
    portal.update({});

    expect(portal.target).toBe(defaultContainer);
    expect(warnings).toEqual([expect.objectContaining({
      code: 'UIFN_PORTAL_CONTAINER_NOT_FOUND',
      details: { selector },
    })]);
    portal.destroy();
    scope.destroy();
  });

  it.each(malformedSelectors)('default container selector %s falls back to the body with one warning', (selector) => {
    const node = document.createElement('div');
    document.body.append(node);
    const warnings: UIFnEnvironmentWarning[] = [];
    const scope = createUIFnDomScope({
      root: document,
      environment: {
        mode: 'development',
        warn: (warning) => warnings.push(warning),
        capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: selector },
      },
    });

    const portal = createUIFnPortal(scope, { id: 'example-portal', node });

    expect(portal.target).toBe(document.body);
    expect(warnings).toEqual([expect.objectContaining({
      code: 'UIFN_PORTAL_CONTAINER_NOT_FOUND',
      details: { selector },
    })]);
    portal.destroy();
    scope.destroy();
  });

  it('a rejected target update throws the typed error and preserves the mount and branch registration', () => {
    const scope = createUIFnDomScope({ root: document });
    const layerElement = document.createElement('div');
    const source = document.createElement('div');
    const initialTarget = document.createElement('div');
    const outside = document.createElement('div');
    const node = document.createElement('button');
    source.append(node);
    document.body.append(layerElement, source, initialTarget, outside);

    let dismissed = false;
    let branchReleased = 0;
    const stack = createUIFnDismissableLayerStack(scope);
    const layer = stack.register({
      element: layerElement,
      onDismiss: () => {
        dismissed = true;
      },
    });
    const portal = createUIFnPortal(scope, {
      id: 'example-mounted-portal',
      node,
      target: initialTarget,
      registerBranch: (element) => {
        const release = layer.addBranch(element);
        return () => {
          branchReleased += 1;
          release();
        };
      },
    });

    let thrown: unknown;
    try {
      portal.update({ target: () => null });
    } catch (error) {
      thrown = error;
    }

    expect(isUIFnError(thrown)).toBe(true);
    expect((thrown as { code: string }).code).toBe('UIFN_DOM_SCOPE_INVALID');
    expect(branchReleased).toBe(0);
    expect(portal.mounted).toBe(true);
    expect(portal.target).toBe(initialTarget);
    expect(node.parentNode).toBe(initialTarget);

    node.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    expect(dismissed).toBe(false);

    outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    expect(dismissed).toBe(true);

    portal.update({ restoreOnDestroy: true });
    expect(portal.target).toBe(initialTarget);

    portal.destroy();
    expect(branchReleased).toBe(2);
    layer.destroy();
    stack.destroy();
    scope.destroy();
  });

  it('rethrows failures that are not selector syntax errors', async () => {
    const { queryUIFnSelector } = await import('./selector');
    const failure = new TypeError('example failure');
    expect(() => queryUIFnSelector({ querySelector: () => { throw failure; } } as never, 'div')).toThrow(failure);
  });
});

describe('menu item lookup by data-value', () => {
  const awkward = 'say "hi"\\back\nslash';

  it.each([
    ['quote, backslash and line break', awkward],
    ['malformed selector text', '[data-x="'],
    ['malformed pseudo-element selector text', ':::'],
  ])('focuses the item whose value contains %s, not a prefix match', async (_label, value) => {
    const prefixValue = value.slice(0, Math.min(4, value.length - 1));
    const platform = createUIFnDomPlatform({ root: document });
    const controller = createMenuController({
      defaultOpen: true,
      items: [{ id: prefixValue, textValue: 'Prefix' }, { id: value, textValue: 'Exact' }],
    }, { scopeId: 'example-menu' });
    controller.actions.focusItem(value);
    const trigger = document.createElement('button');
    const content = document.createElement('div');
    const prefix = document.createElement('button');
    prefix.setAttribute('data-value', prefixValue);
    const exact = document.createElement('button');
    exact.setAttribute('data-value', value);
    content.append(prefix, exact);
    document.body.append(trigger, content);

    const binding = createUIFnMenuDomBinding({ platform, controller, trigger, content, portalManagedExternally: true });
    await vi.waitFor(() => expect(document.activeElement).toBe(exact));

    binding.destroy();
    platform.destroy();
  });
});

describe('Menu DOM setup on a shared platform', () => {
  function setup() {
    const platform = createUIFnDomPlatform({ root: document });
    // The shared layer stack owns its document listeners for the platform's whole lifetime.
    void platform.layers;
    const controller = createMenuController({}, { scopeId: 'example-menu' });
    const trigger = document.createElement('button');
    const content = document.createElement('div');
    document.body.append(trigger, content);
    return { platform, controller, trigger, content };
  }

  it('waits for an unresolved portal callback without acquiring resources', () => {
    const fixture = setup();
    const { platform, controller, content } = fixture;
    const resources = platform.scope.resources();
    const portalTarget = vi.fn<() => Element | null>().mockReturnValue(null);
    try {
      const binding = createUIFnMenuDomBinding({ ...fixture, portalTarget });
      expect(platform.scope.resources()).toEqual(resources);
      const container = document.body.appendChild(document.createElement('section'));
      portalTarget.mockReturnValue(container);
      binding.update();
      expect(content.parentElement).toBe(container);
      binding.destroy();
      expect(platform.scope.resources()).toEqual(resources);
    } finally {
      controller.destroy();
      platform.destroy();
    }
  });

  it('restores the portal and releases resources when positioning setup throws', () => {
    const fixture = setup();
    const { platform, controller, content } = fixture;
    const resources = platform.scope.resources();
    const container = document.body.appendChild(document.createElement('section'));
    const positioner = vi.fn().mockReturnValueOnce(content).mockImplementation(() => {
      throw new Error('Positioner unavailable');
    });
    try {
      expect(() => createUIFnMenuDomBinding({ ...fixture, positioner, portalTarget: container }))
        .toThrow('Positioner unavailable');
      expect(content.parentElement).toBe(document.body);
      expect(platform.scope.resources()).toEqual(resources);
    } finally {
      controller.destroy();
      platform.destroy();
    }
  });
});
