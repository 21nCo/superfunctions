// @vitest-environment jsdom
import { createDialogController } from '@uifn/core/primitives/dialog';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireUIFnDomPlatform,
  acquireUIFnDomPlatformForAdapter,
  createUIFnDomPlatform,
  createUIFnOverlayDomBinding,
} from './index';
import { mountPopup } from './popup-ownership';

const cleanup: Array<() => void> = [];

function element(parent: HTMLElement = document.body) {
  return parent.appendChild(document.createElement('div'));
}

function lease(acquire: typeof acquireUIFnDomPlatform) {
  const result = acquire({ root: document });
  cleanup.push(result.release);
  return result;
}

afterEach(() => {
  cleanup.splice(0).reverse().forEach((release) => release());
  document.body.replaceChildren();
});

describe('platform modal ownership', () => {
  it('creates a working modal manager for an independently owned platform', () => {
    const platform = createUIFnDomPlatform({ root: document });
    cleanup.push(platform.destroy);
    const { modals } = platform;
    const modal = modals.acquire({ content: element() });
    expect(platform.modals.topModalId).toBe(modal.id);
    platform.destroy();
    expect(modals.size).toBe(0);
    expect(document.body.style.overflow).toBe('');
    expect(() => platform.modals).toThrow();
  });

  it.each([true, false])('shares one manager until the last release (adapter first: %s)', (adapterFirst) => {
    const first = lease(adapterFirst ? acquireUIFnDomPlatformForAdapter : acquireUIFnDomPlatform);
    const second = lease(adapterFirst ? acquireUIFnDomPlatform : acquireUIFnDomPlatformForAdapter);
    expect(first.platform).toBe(second.platform);
    const { modals, scope } = first.platform;
    const background = element();
    modals.acquire({ content: element() });
    expect(background.inert).toBe(true);
    first.release();
    first.release();
    expect(second.platform.modals).toBe(modals);
    expect(scope.resources().modalLock).toBe(1);
    expect(document.body.style.overflow).toBe('hidden');
    second.release();
    expect(scope.destroyed).toBe(true);
    expect(modals.size).toBe(0);
    expect(background.inert).toBe(false);
    expect(document.body.style.overflow).toBe('');
  });

  it('opens an adapter dialog with a portalled popup before any public lease', () => {
    const { platform } = lease(acquireUIFnDomPlatformForAdapter);
    const content = element();
    content.setAttribute('aria-label', 'Test dialog');
    const popup = element();
    const unmount = mountPopup(platform.scope, element(content), popup);
    cleanup.push(unmount);
    const controller = createDialogController({ defaultOpen: true }, { scopeId: 'test-dialog' });
    cleanup.push(() => controller.destroy());
    const binding = createUIFnOverlayDomBinding({ platform, controller, content, portalManagedExternally: true });
    cleanup.push(binding.destroy);
    expect(platform.scope.resources().modalLock).toBe(1);
    expect(popup.inert).toBeFalsy();
    const { modals } = lease(acquireUIFnDomPlatform).platform;
    expect(modals.size).toBe(1);
    unmount();
    expect(popup.inert).toBe(true);
    binding.destroy();
    expect(modals.size).toBe(0);
    expect(popup.inert).toBe(false);
  });
});
