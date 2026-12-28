// @vitest-environment jsdom
import { createComboboxController } from '@uifn/core/primitives/combobox';
import { createSelectController } from '@uifn/core/primitives/select';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUIFnPopupAdapterBinding, type UIFnAdapterDomBindingHandle } from './adapter-bindings';
import { createUIFnDomPlatform, type UIFnDomPlatform } from './platform';
import { createUIFnPortal } from './portal';

let platform: UIFnDomPlatform;
let app: HTMLElement;
const bindings: UIFnAdapterDomBindingHandle[] = [];

function append(parent: ParentNode, tag = 'div'): HTMLElement {
  return parent.appendChild(document.createElement(tag));
}

beforeEach(() => {
  app = append(document.body);
  platform = createUIFnDomPlatform({ root: document });
});

afterEach(() => {
  bindings.reverse().forEach((binding) => binding.destroy());
  bindings.length = 0;
  platform.destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function popup(owner: HTMLElement, target: Element | ShadowRoot, kind = 'Select') {
  const root = append(owner);
  root.id = `test-popup-${bindings.length}`;
  const combo = kind !== 'Select';
  const parts: Record<string, HTMLElement | null> = {
    trigger: kind === 'input only' ? null : append(root, 'button'),
    input: combo ? append(root, 'input') : null,
    content: append(root),
  };
  const controller = (combo ? createComboboxController : createSelectController)(
    { items: ['Apple'] }, { scopeId: 'test-popup' },
  );
  bindings.push(controller);
  createUIFnPopupAdapterBinding({
    trigger: 'trigger', fallbackTrigger: 'input', reference: ['input', 'trigger'],
  })({
    platform, root, controller: controller as never, portalManagedExternally: false,
    bridge: {
      definition: { name: combo ? 'Combobox' : 'Select' },
      getElement: (part) => parts[part] ?? null,
      getElementEntries: () => [],
      getPortalTarget: (part) => part === 'content' ? target : undefined,
    },
    add: (binding) => bindings.push(binding),
  });
  controller.actions.setOpen(true);
  return { list: parts.content!, close: () => controller.actions.setOpen(false) };
}

function swipe(element: HTMLElement) {
  const event = new Event('touchmove', { composed: true, bubbles: true, cancelable: true });
  Object.defineProperty(event, 'touches', { value: [{}] });
  element.dispatchEvent(event);
  return event.defaultPrevented;
}

function scrollable(element: HTMLElement) {
  element.style.overflowY = 'auto';
  Object.defineProperties(element, { scrollHeight: { value: 200 }, clientHeight: { value: 80 } });
}

describe('modal background', () => {
  it.each([false, true])('isolates each level up to the document and restores it (outer closes first: %s)', (outerFirst) => {
    const beside = append(app, 'button');
    beside.setAttribute('aria-hidden', 'false');
    beside.style.pointerEvents = 'auto';
    const host = append(app);
    const shadow = host.attachShadow({ mode: 'open' });
    const alreadyInert = append(shadow);
    alreadyInert.inert = true;
    alreadyInert.setAttribute('inert', '');
    const content = append(append(shadow));
    const input = append(content, 'input');
    const innerContent = append(shadow);
    const outside = append(document.body);
    const outer = platform.modals.acquire({ content, branches: [input] });
    expect([app, host, content, input].some((node) => node.inert)).toBe(false);
    expect(beside.inert && outside.inert && innerContent.inert).toBe(true);
    expect(beside.style.pointerEvents).toBe('none');
    expect(beside.getAttribute('aria-hidden')).toBe('true');
    input.focus();
    expect(shadow.activeElement).toBe(input);
    expect(platform.scope.getActiveElement()).toBe(input);

    const inner = platform.modals.acquire({ content: innerContent });
    expect(content.parentElement!.inert).toBe(true);
    expect(innerContent.inert).toBe(false);
    (outerFirst ? outer : inner).destroy();
    expect(content.parentElement!.inert).toBe(outerFirst);
    expect(innerContent.inert).toBe(!outerFirst);
    expect(beside.inert).toBe(true);
    (outerFirst ? inner : outer).destroy();

    expect(beside.inert || outside.inert || innerContent.inert).toBe(false);
    expect(beside.getAttribute('aria-hidden')).toBe('false');
    expect(beside.style.pointerEvents).toBe('auto');
    expect(alreadyInert.inert).toBe(true);
    expect(alreadyInert.hasAttribute('inert')).toBe(true);
    expect(document.body.style.overflow).toBe('');
  });

  it.each(['sibling', 'shadow host', 'shared shadow'])('admits only the late popup in a nonempty %s', (place) => {
    const parent = place === 'shared shadow' ? app.attachShadow({ mode: 'open' }) : app;
    const content = append(parent);
    const host = append(parent);
    const target = place === 'shadow host' ? host.attachShadow({ mode: 'open' }) : host;
    const other = append(target, 'button');
    const empty = append(parent);
    empty.setAttribute('data-uifn-portal-id', 'test-unrelated');
    const modal = platform.modals.acquire({ content });
    expect(host.inert).toBe(true);
    const { list, close } = popup(content, target);
    expect(list.parentNode).toBe(target);
    expect(host.inert || list.inert).toBeFalsy();
    expect(other.inert && empty.inert).toBe(true);
    close();
    expect(host.inert).toBe(true);
    modal.destroy();
    expect(host.inert || other.inert || empty.inert).toBe(false);
  });

  it('recomputes the path when a detached popup host joins an isolated container', async () => {
    const content = append(app);
    const target = append(app);
    const sibling = append(target);
    const host = document.createElement('div');
    const modal = platform.modals.acquire({ content });
    const { close } = popup(content, host.attachShadow({ mode: 'open' }));
    expect(target.inert).toBe(true);
    target.append(host);
    await Promise.resolve();
    expect(target.inert).toBe(false);
    expect(sibling.inert).toBe(true);
    close();
    expect(target.inert).toBe(true);
    modal.destroy();
    expect(sibling.inert).toBe(false);
  });

  it('keeps a body dialog and its popups separate from other open popups', () => {
    const content = append(document.body);
    const outside = popup(app, document.body);
    const modal = platform.modals.acquire({ content });
    const owned = popup(content, document.body);
    const nested = popup(owned.list, document.body);
    expect(outside.list.inert).toBe(true);
    expect(owned.list.inert || nested.list.inert).toBeFalsy();
    owned.close();
    expect(nested.list.inert).toBe(true);
    modal.destroy();
    expect(outside.list.inert || owned.list.inert || nested.list.inert).toBe(false);
  });

  it.each(['input only', 'Select', 'Combobox'])('allows iOS list scrolling only for the current dialog (%s)', (kind) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('iPhone');
    vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const behind = append(app);
    scrollable(behind);
    const content = append(app);
    const target = append(app).attachShadow({ mode: 'open' });
    const { list } = popup(content, target, kind);
    const option = append(list);
    scrollable(list);
    const outer = platform.modals.acquire({ content });
    expect(document.body.style.position).toBe('fixed');
    expect(swipe(option)).toBe(false);
    expect(swipe(behind)).toBe(true);
    const inner = platform.modals.acquire({ content: append(app) });
    expect(swipe(option)).toBe(true);
    inner.destroy();
    expect(swipe(option)).toBe(false);
    outer.destroy();
    expect(swipe(behind)).toBe(false);
    expect(document.body.style.position).toBe('');
  });

  it('checks a detached shadow host once it joins the page', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const warn = vi.fn();
    vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: () => 'uifn-missing',
    } as unknown as CSSStyleDeclaration);
    const node = append(app);
    node.setAttribute('data-uifn-component', 'popover');
    const mount = () => createUIFnPortal(platform.scope, {
      id: 'test-portal', target: shadow, node, environment: { mode: 'development', warn },
    });
    const settle = async () => {
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1000);
    };
    const portal = mount();
    await settle();
    expect(warn).not.toHaveBeenCalled();
    app.append(host);
    await settle();
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'UIFN_PORTAL_STYLESHEET_MISSING' }));
    portal.update({});
    await settle();
    expect(warn).toHaveBeenCalledOnce();
    portal.destroy();
  });
});
