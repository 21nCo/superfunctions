// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMenuController } from '@uifn/core';
import { isUIFnError } from '@uifn/core/errors';

const overlayOptions = vi.hoisted(() => [] as Array<{ trigger: () => HTMLElement | null }>);
vi.mock('./overlay', () => ({
  createUIFnOverlayDomBinding: (options: { trigger: () => HTMLElement | null }) => {
    overlayOptions.push(options);
    return { update: () => undefined, destroy: () => undefined };
  },
}));

const { uifnTourOverlayAdapterBinding } = await import('./adapter-bindings');
const { createUIFnMenuDomBinding } = await import('./navigation');
const { createUIFnDomPlatform } = await import('./platform');
const { createUIFnPortal, resolveUIFnPortalTarget } = await import('./portal');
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

  it.each(malformedSelectors)('portal target %s resolves to no target', (selector) => {
    expect(resolveUIFnPortalTarget(document, selector)).toBeNull();
  });

  it.each(malformedSelectors)('portal with target %s throws the typed missing-target error', (selector) => {
    const scope = createUIFnDomScope({ root: document });
    const node = document.createElement('div');
    document.body.append(node);
    let thrown: unknown;
    try {
      createUIFnPortal(scope, { id: 'example-portal', node, target: selector });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).not.toBeInstanceOf(SyntaxError);
    expect(isUIFnError(thrown)).toBe(true);
    expect((thrown as { code: string }).code).toBe('UIFN_DOM_SCOPE_INVALID');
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
  ])('focuses the item whose value contains %s, not a prefix match', async (_label, value) => {
    const platform = createUIFnDomPlatform({ root: document });
    const controller = createMenuController({
      defaultOpen: true,
      items: [{ id: value.slice(0, 4), textValue: 'Prefix' }, { id: value, textValue: 'Exact' }],
    });
    controller.actions.focusItem(value);
    const trigger = document.createElement('button');
    const content = document.createElement('div');
    const prefix = document.createElement('button');
    prefix.setAttribute('data-value', value.slice(0, 4));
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
