// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { flushSync, mount, tick, unmount } from 'svelte';
import { createShellLayout, type ShellLayoutOptions } from '@uifn/shell';
import PartsHarness from './fixtures/PartsHarness.svelte';
import ShellHarness from './fixtures/ShellHarness.svelte';
import { createReactiveCounter } from './fixtures/reactive-counter.svelte.js';
import type { ShellContext } from '../src/context.js';

afterEach(() => cleanup());

function viewport(narrow: boolean) {
  const listeners = new Set<() => void>();
  const count = () => listeners.size;
  const media = {
    matches: narrow,
    addEventListener: (_type: 'change', listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: () => void) => listeners.delete(listener),
  };
  return {
    matchMedia: () => media,
    count,
    set(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener();
    },
  };
}

function setup(options: { oncontext?: (context: ShellContext) => void; onPanelToggleClick?: (event: MouseEvent) => void; target?: HTMLElement | ShadowRoot; narrow?: boolean; layout?: ShellLayoutOptions; rightPanel?: boolean; withPanel?: boolean; withSidebar?: boolean; onItemClick?: (event: MouseEvent) => void; topBarMode?: 'full' | 'minimal' } = {}) {
  const media = viewport(options.narrow ?? false);
  const layout = createShellLayout({ ...(options.rightPanel === false ? {} : { rightPanel: {} }), ...options.layout, matchMedia: media.matchMedia });
  const result = render(ShellHarness, {
    ...(options.target ? { target: options.target as HTMLElement } : {}),
    props: { layout,
    withPanel: options.withPanel,
    withSidebar: options.withSidebar,
    onPanelToggleClick: options.onPanelToggleClick,
    onItemClick: options.onItemClick,
    topBarMode: options.topBarMode,
    oncontext: options.oncontext },
  });
  return { ...result, layout, media };
}

const sidebarRoot = () => document.querySelector<HTMLElement>('[data-uifn-shell-part="sidebar"]')!;
const shellRoot = () => document.querySelector<HTMLElement>('[data-uifn-shell="root"]')!;
const separator = () => screen.getByRole('separator', { name: 'Resize sidebar' });
const sidebarToggle = () => screen.getByRole('button', { name: 'Toggle sidebar' });

describe('AppShell', () => {
  it('renders the landmarks, the skip link and the current item', async () => {
    setup({ layout: { rightPanel: { open: true } } });
    await tick();
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeTruthy();
    expect(screen.getByRole('main', { name: 'Inbox' })).toBeTruthy();
    expect(screen.getByRole('complementary', { name: 'Details' })).toBeTruthy();
    expect(screen.getByRole('banner')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Workspace' })).toBeTruthy();
    const inbox = screen.getByRole('link', { name: 'Inbox, 3 unread' });
    expect(inbox.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('button', { name: 'Archive' }).hasAttribute('disabled')).toBe(true);

    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(document.querySelector('[data-uifn-shell="root"] > *')).toBe(skip);
    await fireEvent.click(skip);
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('collapses the sidebar to an icon rail and opens it again', async () => {
    setup();
    await tick();
    expect(sidebarToggle().getAttribute('aria-expanded')).toBe('true');
    expect(sidebarToggle().getAttribute('aria-controls')).toBe(sidebarRoot().id);
    await fireEvent.click(sidebarToggle());
    expect(sidebarRoot().dataset.state).toBe('collapsed');
    expect(shellRoot().dataset.sidebar).toBe('collapsed');
    expect(sidebarToggle().getAttribute('aria-expanded')).toBe('false');
    const inbox = screen.getByRole('link', { name: 'Inbox, 3 unread' });
    expect(inbox.getAttribute('title')).toBe('Inbox, 3 unread');
    expect(inbox.querySelector('[data-uifn-shell-part="sidebar-item-label"]')?.hasAttribute('data-visually-hidden')).toBe(true);
    expect(screen.queryByRole('separator')).toBeNull();
    await fireEvent.click(sidebarToggle());
    expect(sidebarRoot().dataset.state).toBe('open');
    expect(inbox.hasAttribute('title')).toBe(false);
  });

  it('resizes the sidebar from the keyboard within its bounds', async () => {
    const { layout } = setup({ layout: { sidebar: { width: 256, minWidth: 200, maxWidth: 400 } } });
    await tick();
    const handle = separator();
    expect(handle.getAttribute('tabindex')).toBe('0');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-valuenow')).toBe('256');
    expect(handle.getAttribute('aria-valuemin')).toBe('200');
    expect(handle.getAttribute('aria-valuemax')).toBe('400');
    await fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(handle.getAttribute('aria-valuenow')).toBe('272');
    await fireEvent.keyDown(handle, { key: 'ArrowLeft', shiftKey: true });
    expect(handle.getAttribute('aria-valuenow')).toBe('208');
    await fireEvent.keyDown(handle, { key: 'End' });
    expect(layout.state.sidebarWidth).toBe(400);
    await fireEvent.keyDown(handle, { key: 'Home' });
    expect(handle.getAttribute('aria-valuenow')).toBe('200');
    expect(shellRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('200px');
    const ignored = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    handle.dispatchEvent(ignored);
    expect(ignored.defaultPrevented).toBe(false);
  });

  it('resizes the sidebar by dragging the handle', async () => {
    const { layout } = setup({ layout: { sidebar: { width: 256 } } });
    await tick();
    const handle = separator();
    await fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 256 });
    expect(sidebarRoot().hasAttribute('data-resizing')).toBe(true);
    await fireEvent.pointerMove(handle, { pointerId: 1, clientX: 300 });
    expect(layout.state.sidebarWidth).toBe(300);
    await fireEvent.pointerMove(handle, { pointerId: 2, clientX: 400 });
    expect(layout.state.sidebarWidth).toBe(300);
    await fireEvent.pointerUp(handle, { pointerId: 1, clientX: 300 });
    expect(sidebarRoot().hasAttribute('data-resizing')).toBe(false);
    await fireEvent.pointerMove(handle, { pointerId: 1, clientX: 360 });
    expect(handle.getAttribute('aria-valuenow')).toBe('300');
  });

  it('opens the sidebar over the content on narrow screens and closes it with Escape', async () => {
    setup({ narrow: true });
    await tick();
    expect(sidebarRoot().hidden).toBe(true);
    expect(screen.queryByRole('separator')).toBeNull();
    const toggle = sidebarToggle();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.focus();
    await fireEvent.click(toggle);
    await tick();
    expect(sidebarRoot().hidden).toBe(false);
    expect(sidebarRoot().dataset.state).toBe('overlay');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeTruthy();
    expect((document.querySelector('main') as HTMLElement & { inert: boolean }).inert).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));

    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await Promise.resolve();
    expect(sidebarRoot().hidden).toBe(true);
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
  });

  it('closes the narrow-screen sidebar from the scrim and after navigation', async () => {
    const onItemClick = vi.fn();
    setup({ narrow: true, onItemClick });
    await tick();
    await fireEvent.click(sidebarToggle());
    await fireEvent.click(document.querySelector('[data-uifn-shell-part="scrim"]')!);
    expect(sidebarRoot().hidden).toBe(true);

    await fireEvent.click(sidebarToggle());
    await fireEvent.click(screen.getByRole('link', { name: 'Inbox, 3 unread' }));
    expect(onItemClick).toHaveBeenCalledTimes(1);
    expect(sidebarRoot().hidden).toBe(true);
  });

  it('keeps the overlay open when an item handler prevents navigation', async () => {
    setup({ narrow: true, onItemClick: (event) => event.preventDefault() });
    await tick();
    await fireEvent.click(sidebarToggle());
    await fireEvent.click(screen.getByRole('link', { name: 'Inbox, 3 unread' }));
    expect(sidebarRoot().hidden).toBe(false);
  });

  it('drops the overlay when the viewport widens', async () => {
    const { media } = setup({ narrow: true });
    await tick();
    await fireEvent.click(sidebarToggle());
    media.set(false);
    await tick();
    expect(shellRoot().hasAttribute('data-narrow')).toBe(false);
    expect(sidebarRoot().dataset.state).toBe('open');
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
  });

  it('toggles the side panel as a column on wide screens', async () => {
    const { layout } = setup();
    await tick();
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    const panel = document.querySelector<HTMLElement>('aside')!;
    expect(panel.hidden).toBe(true);
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    await fireEvent.click(toggle);
    expect(panel.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(layout.state.rightPanelOpen).toBe(true);
    expect(panel.hasAttribute('data-sheet')).toBe(false);
  });

  it('opens the side panel as a sheet on narrow screens without changing the saved preference', async () => {
    const { layout } = setup({ narrow: true });
    await tick();
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    const panel = document.querySelector<HTMLElement>('aside')!;
    await fireEvent.click(toggle);
    await tick();
    expect(panel.hidden).toBe(false);
    expect(panel.hasAttribute('data-sheet')).toBe(true);
    expect(layout.state.rightPanelOpen).toBe(false);
    expect(document.activeElement).toBe(panel);
    expect((document.querySelector('main') as HTMLElement & { inert: boolean }).inert).toBe(true);
    await fireEvent.keyDown(panel, { key: 'Escape' });
    await Promise.resolve();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('runs a toggle click handler first and lets it keep the state', async () => {
    const onPanelToggleClick = vi.fn((event: MouseEvent) => event.preventDefault());
    const { layout } = setup();
    await tick();
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    await fireEvent.click(toggle);
    expect(layout.state.rightPanelOpen).toBe(true);
    cleanup();
    const second = setup({ onPanelToggleClick });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    expect(onPanelToggleClick).toHaveBeenCalledTimes(1);
    expect(second.layout.state.rightPanelOpen).toBe(false);
  });

  it('renders no panel toggle without a panel', async () => {
    setup({ withPanel: false });
    await tick();
    expect(screen.queryByRole('button', { name: 'Toggle details panel' })).toBeNull();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(shellRoot().hasAttribute('data-panel')).toBe(false);
  });

  it('keeps only the toggle and actions in a minimal top bar', async () => {
    const { layout } = setup();
    await tick();
    expect(screen.getByText('Inbox', { selector: '[data-uifn-shell-part="topbar-title"]' })).toBeTruthy();
    layout.setTopBarMode('minimal');
    await tick();
    const header = screen.getByRole('banner');
    expect(header.dataset.mode).toBe('minimal');
    expect(header.querySelector('[data-uifn-shell-part="topbar-title"]')).toBeNull();
    expect(header.textContent).not.toContain('Search');
    expect(screen.getByRole('button', { name: 'Toggle sidebar' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Toggle details panel' })).toBeTruthy();
  });

  it('keeps the skip link out of reach while an overlay is open', async () => {
    setup({ narrow: true });
    await tick();
    const skip = screen.getByRole('link', { name: 'Skip to main content' }) as HTMLElement & { inert: boolean };
    expect(skip.inert).toBe(false);
    await fireEvent.click(sidebarToggle());
    expect(skip.inert).toBe(true);
  });

  it('returns focus to the toggle when navigation closes the narrow-screen sidebar', async () => {
    setup({ narrow: true });
    await tick();
    const toggle = sidebarToggle();
    toggle.focus();
    await fireEvent.click(toggle);
    await tick();
    const projects = screen.getByRole('link', { name: 'Projects' });
    projects.focus();
    await fireEvent.click(projects);
    await tick();
    await Promise.resolve();
    expect(sidebarRoot().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it('shows one overlay when the layout opens the sidebar over the panel sheet', async () => {
    const { layout } = setup({ narrow: true });
    await tick();
    const panelToggle = screen.getByRole('button', { name: 'Toggle details panel' });
    panelToggle.focus();
    await fireEvent.click(panelToggle);
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    expect(document.activeElement).toBe(panel);
    layout.toggleSidebar();
    await tick();
    expect(panel.hidden).toBe(true);
    const slot = document.querySelector('[data-uifn-shell-part="sidebar-slot"]') as HTMLElement & { inert: boolean };
    expect(slot.inert).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(sidebarRoot().hidden).toBe(true);
    expect(document.activeElement).toBe(panelToggle);
  });

  it('returns focus when a wider viewport hides the panel sheet', async () => {
    const { media } = setup({ narrow: true });
    await tick();
    const panelToggle = screen.getByRole('button', { name: 'Toggle details panel' });
    panelToggle.focus();
    await fireEvent.click(panelToggle);
    await tick();
    media.set(false);
    await tick();
    await Promise.resolve();
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(document.activeElement).toBe(panelToggle);
  });

  it('ends a drag when the handle goes away and leaves modified arrows to the browser', async () => {
    const { layout } = setup({ layout: { sidebar: { width: 256 } } });
    await tick();
    const handle = separator();
    const altArrow = new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true });
    handle.dispatchEvent(altArrow);
    expect(altArrow.defaultPrevented).toBe(false);
    expect(layout.state.sidebarWidth).toBe(256);
    await fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientX: 256 });
    expect(sidebarRoot().hasAttribute('data-resizing')).toBe(true);
    layout.toggleSidebar();
    await tick();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(sidebarRoot().hasAttribute('data-resizing')).toBe(false);
  });

  it('shows an initial for text-only items and a dot for badges on the collapsed rail', async () => {
    const { layout } = setup();
    layout.toggleSidebar();
    await tick();
    const projects = screen.getByRole('link', { name: 'Projects' });
    expect(projects.querySelector('[data-initial]')?.textContent).toBe('P');
    const inbox = screen.getByRole('link', { name: 'Inbox, 3 unread' });
    expect(inbox.querySelector('[data-uifn-shell-part="sidebar-item-badge"]')).toBeNull();
    expect(inbox.hasAttribute('data-badge')).toBe(true);
  });

  it('toggles the panel of a supplied layout created without a right panel', async () => {
    setup({ rightPanel: false });
    await tick();
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    const panel = document.querySelector<HTMLElement>('aside')!;
    await fireEvent.click(toggle);
    expect(panel.hidden).toBe(false);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await fireEvent.click(toggle);
    expect(panel.hidden).toBe(true);
  });

  it('renders no sidebar toggle without a sidebar', async () => {
    const { layout } = setup({ narrow: true, withSidebar: false });
    await tick();
    expect(screen.queryByRole('button', { name: 'Toggle sidebar' })).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
    expect(layout.state.sidebarOverlayOpen).toBe(false);
  });

  it('keeps Tab inside an open overlay', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(sidebarToggle());
    await tick();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(document.activeElement).toBe(nav);
    const inbox = screen.getByRole('link', { name: 'Inbox, 3 unread' });
    const projects = screen.getByRole('link', { name: 'Projects' });
    const close = screen.getByRole('button', { name: 'Close sidebar' });
    const archive = screen.getByRole('button', { name: 'Archive' });
    expect(archive.hasAttribute('disabled')).toBe(true);
    const forward = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    nav.dispatchEvent(forward);
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(inbox);
    projects.focus();
    const wrap = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    projects.dispatchEvent(wrap);
    expect(wrap.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    close.dispatchEvent(back);
    expect(document.activeElement).toBe(projects);
  });

  it('leaves a modified Tab to the browser while an overlay is open', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(sidebarToggle());
    await tick();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    expect(document.activeElement).toBe(nav);
    for (const modifier of ['ctrlKey', 'altKey', 'metaKey'] as const) {
      const event = new KeyboardEvent('keydown', { key: 'Tab', [modifier]: true, bubbles: true, cancelable: true });
      nav.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(nav);
    }
  });

  it('returns focus to the opener when making the shell inert blurs it before the overlay opens', async () => {
    // Browsers blur a focused element as soon as it becomes inert; jsdom does not, so the setter does it here.
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'inert');
    const setAttribute = Element.prototype.setAttribute;
    const blurIfInside = (element: Element) => {
      const active = document.activeElement as HTMLElement | null;
      if (active && element.contains(active)) active.blur();
    };
    Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
      setAttribute.call(this, name, value);
      if (name === 'inert') blurIfInside(this);
    };
    Object.defineProperty(HTMLElement.prototype, 'inert', {
      configurable: true,
      get(this: HTMLElement) {
        return descriptor?.get ? descriptor.get.call(this) : this.hasAttribute('inert');
      },
      set(this: HTMLElement, value: boolean) {
        if (descriptor?.set) descriptor.set.call(this, value);
        else if (value) setAttribute.call(this, 'inert', '');
        else this.removeAttribute('inert');
        if (value) blurIfInside(this);
      },
    });
    try {
      const { layout } = setup({ narrow: true });
      await tick();
      const toggle = sidebarToggle();
      toggle.focus();
      layout.toggleSidebar();
      await tick();
      expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
      await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await tick();
      await Promise.resolve();
      expect(sidebarRoot().hidden).toBe(true);
      expect(document.activeElement).toBe(toggle);
    } finally {
      Element.prototype.setAttribute = setAttribute;
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'inert', descriptor);
      else delete (HTMLElement.prototype as { inert?: boolean }).inert;
    }
  });

  it('keeps Tab on the close button of a panel sheet with no other stops', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    const close = screen.getByRole('button', { name: 'Close details' });
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    panel.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
    close.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(close);
  });

  it('closes each narrow-screen overlay from its close button and returns focus', async () => {
    setup({ narrow: true });
    await tick();
    expect(screen.queryByRole('button', { name: 'Close sidebar' })).toBeNull();
    const toggle = sidebarToggle();
    toggle.focus();
    await fireEvent.click(toggle);
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Close sidebar' }));
    await tick();
    await Promise.resolve();
    expect(sidebarRoot().hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);

    const panelToggle = screen.getByRole('button', { name: 'Toggle details panel' });
    panelToggle.focus();
    await fireEvent.click(panelToggle);
    await tick();
    const close = screen.getByRole('button', { name: 'Close details' });
    close.focus();
    await fireEvent.click(close);
    await tick();
    await Promise.resolve();
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(document.activeElement).toBe(panelToggle);
  });

  it('returns focus to the opener when a wider viewport drops the sidebar overlay', async () => {
    const { media } = setup({ narrow: true });
    await tick();
    const toggle = sidebarToggle();
    toggle.focus();
    await fireEvent.click(toggle);
    await tick();
    screen.getByRole('link', { name: 'Projects' }).focus();
    media.set(false);
    await tick();
    await Promise.resolve();
    expect(sidebarRoot().hidden).toBe(false);
    expect(document.activeElement).toBe(toggle);
  });

  it('shows no close button on the desktop panel column', async () => {
    setup({ layout: { rightPanel: { open: true } } });
    await tick();
    expect(screen.queryByRole('button', { name: 'Close details' })).toBeNull();
  });

  it('falls back to main when the opener can no longer take focus', async () => {
    const { rerender } = setup({ narrow: true });
    await tick();
    const panelToggle = screen.getByRole('button', { name: 'Toggle details panel' });
    panelToggle.focus();
    await fireEvent.click(panelToggle);
    await tick();
    await rerender({ panelToggleDisabled: true });
    expect(panelToggle.matches(':disabled')).toBe(true);
    await fireEvent.keyDown(document.querySelector('aside')!, { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('moves focus to main when narrowing hides the focused desktop panel', async () => {
    const { media } = setup({ layout: { rightPanel: { open: true } } });
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    panel.focus();
    media.set(true);
    await tick();
    await Promise.resolve();
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('ignores a sidebar overlay the layout opens when the shell has no sidebar', async () => {
    const { layout } = setup({ narrow: true, withSidebar: false });
    await tick();
    layout.setSidebarOverlayOpen(true);
    await tick();
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
    expect((screen.getByRole('main') as HTMLElement & { inert: boolean }).inert).toBe(false);
  });

  it('follows the layout when a subscriber turns down a panel change', async () => {
    const { layout } = setup();
    await tick();
    const unsubscribe = layout.subscribe((state) => {
      if (state.rightPanelOpen) layout.setRightPanelOpen(false);
    });
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    await fireEvent.click(toggle);
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    unsubscribe();
  });

  it('finds its parts inside a shadow root', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    setup({ narrow: true, target: shadow });
    await tick();
    const panelToggle = shadow.querySelector<HTMLElement>('[data-uifn-shell-part="panel-toggle"]')!;
    panelToggle.focus();
    await fireEvent.click(panelToggle);
    await tick();
    expect(shadow.activeElement).toBe(shadow.querySelector('aside'));
    const skip = shadow.querySelector<HTMLElement>('[data-uifn-shell-part="skip-link"]')!;
    await fireEvent.keyDown(shadow.querySelector('aside')!, { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(shadow.activeElement).toBe(panelToggle);
    await fireEvent.click(skip);
    expect(shadow.activeElement).toBe(shadow.querySelector('main'));
    host.remove();
  });

  it('closes the visible panel sheet on Escape when the shell has no sidebar', async () => {
    const { layout } = setup({ narrow: true, withSidebar: false });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    layout.setSidebarOverlayOpen(true);
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    expect(panel.hidden).toBe(false);
    await fireEvent.keyDown(panel, { key: 'Escape' });
    expect(panel.hidden).toBe(true);
  });

  it('moves focus to main when narrowing removes the focused resize handle', async () => {
    const { media } = setup();
    await tick();
    separator().focus();
    media.set(true);
    await tick();
    await Promise.resolve();
    expect(screen.queryByRole('separator')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('mounts into a detached element with an open overlay', async () => {
    const media = viewport(true);
    const layout = createShellLayout({ rightPanel: {}, matchMedia: media.matchMedia });
    layout.setSidebarOverlayOpen(true);
    const target = document.createElement('div');
    const app = mount(ShellHarness, { target, props: { layout } });
    expect(() => flushSync()).not.toThrow();
    expect(target.querySelector('[data-uifn-shell-part="sidebar"]')?.hasAttribute('hidden')).toBe(false);
    void unmount(app);
  });

  it('moves Tab between buttons inside a component in the panel sheet', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    inner.innerHTML = '<button type="button">First</button><button type="button">Second</button>';
    panel.append(host);
    const [first, second] = Array.from(inner.querySelectorAll('button'));
    first.focus();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, composed: true }));
    expect(inner.activeElement).toBe(second);
    host.remove();
  });

  it('keeps one overlay when a sidebar is added while the layout has it open', async () => {
    const { layout, rerender } = setup({ narrow: true, withSidebar: false });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    layout.setSidebarOverlayOpen(true);
    await rerender({ withSidebar: true });
    await tick();
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(sidebarRoot().hidden).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
  });

  it('brings focus back into the overlay when its focused control is removed', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    const button = document.createElement('button');
    panel.append(button);
    await Promise.resolve();
    button.focus();
    button.remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(panel);
  });

  it('focuses the navigation when the sidebar overlay has nothing to tab to', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(sidebarToggle());
    await tick();
    for (const link of document.querySelectorAll('[data-uifn-shell-part="sidebar"] a')) link.removeAttribute('href');
    document.querySelector('[data-uifn-shell-part="overlay-header"]')?.remove();
    (document.activeElement as HTMLElement).blur();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    shellRoot().dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
  });

  it('counts a frame as one tab stop in the panel sheet', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    const before = document.createElement('button');
    const frame = document.createElement('iframe');
    const after = document.createElement('button');
    panel.append(before, frame, after);
    before.focus();
    before.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(frame);
    frame.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(after);
    for (const element of [before, frame, after]) element.remove();
  });

  it('brings focus back into the overlay when its focused control is disabled in place', async () => {
    setup({ narrow: true });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    const panel = document.querySelector<HTMLElement>('aside')!;
    const button = document.createElement('button');
    panel.append(button);
    await Promise.resolve();
    button.focus();
    button.disabled = true;
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(panel);
    button.remove();
  });

  it('passes focusout events on to the caller', async () => {
    const onfocusout = vi.fn();
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    render(OwnLayout, { props: { onfocusout } });
    await tick();
    const link = screen.getByRole('link', { name: 'Home' });
    link.focus();
    link.blur();
    expect(onfocusout).toHaveBeenCalledTimes(1);
  });

  it('creates and destroys its own layout when none is given', async () => {
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    const { unmount } = render(OwnLayout);
    await tick();
    expect(sidebarRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('');
    expect(shellRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('232px');
    unmount();
  });
  it('listens to the viewport only while its own layout is mounted', async () => {
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    const media = viewport(false);
    const target = document.createElement('div');
    document.body.append(target);
    const early = mount(OwnLayout, { target, props: { options: { matchMedia: media.matchMedia } } });
    void unmount(early);
    expect(media.count()).toBe(0);

    const mounted = mount(OwnLayout, { target, props: { options: { matchMedia: media.matchMedia } } });
    flushSync();
    expect(media.count()).toBe(1);
    media.set(true);
    flushSync();
    expect(target.querySelector('[data-uifn-shell="root"]')?.hasAttribute('data-narrow')).toBe(true);
    void unmount(mounted);
    expect(media.count()).toBe(0);
    target.remove();
  });
  it('pairs the add and remove methods of a media list with a legacy listener pair', async () => {
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    const listeners = new Set<() => void>();
    const added: string[] = [];
    const media = {
      matches: false,
      addEventListener: (_type: 'change', listener: () => void) => { added.push('event'); listeners.add(listener); },
      addListener: (listener: () => void) => { added.push('legacy'); listeners.add(listener); },
      removeListener: (listener: () => void) => listeners.delete(listener),
    };
    const target = document.createElement('div');
    document.body.append(target);
    const app = mount(OwnLayout, { target, props: { options: { matchMedia: () => media } } });
    flushSync();
    expect(added).toEqual(['legacy']);
    expect(listeners.size).toBe(1);
    void unmount(app);
    expect(listeners.size).toBe(0);
    target.remove();
  });
});

describe('AppShell edge cases', () => {
  const tab = (target: Element, shiftKey = false) => {
    const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true, composed: true });
    target.dispatchEvent(event);
    return event;
  };

  async function openSheet() {
    await fireEvent.click(screen.getByRole('button', { name: 'Toggle details panel' }));
    await tick();
    return document.querySelector<HTMLElement>('aside')!;
  }

  /** Opens the panel sheet with a component in it and focuses the button inside the component's shadow root. */
  async function focusInShadowComponent() {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    const button = document.createElement('button');
    inner.append(button);
    panel.append(host);
    await Promise.resolve();
    button.focus();
    return { panel, host, inner, button };
  }

  function parts(options: { narrow?: boolean; customSidebar?: boolean; sidebarKey?: { value: number }; oncontext?: (context: ShellContext) => void; onSidebarToggleClick?: (event: MouseEvent) => void } = {}) {
    const media = viewport(options.narrow ?? false);
    const layout = createShellLayout({ matchMedia: media.matchMedia });
    const result = render(PartsHarness, { props: { layout, customSidebar: options.customSidebar, sidebarKey: options.sidebarKey, oncontext: options.oncontext, onSidebarToggleClick: options.onSidebarToggleClick } });
    return { layout, media, rerender: result.rerender };
  }

  it('counts a frame inside a component shadow root as a tab stop in the overlay', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const before = document.createElement('button');
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    const frame = document.createElement('iframe');
    inner.append(frame);
    const after = document.createElement('button');
    panel.append(before, host, after);
    before.focus();
    tab(before);
    expect(inner.activeElement).toBe(frame);
    tab(frame);
    expect(document.activeElement).toBe(after);
    tab(after, true);
    expect(inner.activeElement).toBe(frame);
    for (const element of [before, host, after]) element.remove();
  });

  it('keeps a positive tabindex ahead of a frame that comes first in the document', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const frame = document.createElement('iframe');
    const first = document.createElement('button');
    first.tabIndex = 1;
    panel.append(frame, first);
    const close = screen.getByRole('button', { name: 'Close details' });
    panel.focus();
    tab(panel);
    expect(document.activeElement).toBe(first);
    tab(first);
    expect(document.activeElement).toBe(close);
    tab(close);
    expect(document.activeElement).toBe(frame);
    for (const element of [frame, first]) element.remove();
  });

  it('brings focus back into the overlay when a control is removed inside a component shadow root', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    const wrapper = document.createElement('div');
    const button = document.createElement('button');
    wrapper.append(button);
    inner.append(wrapper);
    panel.append(host);
    await Promise.resolve();
    await Promise.resolve();
    button.focus();
    expect(inner.activeElement).toBe(button);
    // Removing the focused control in the shadow tree fires no focusout at the shell in browsers that skip blur on
    // removal; the observer on the shadow root sees it.
    const focusout = vi.fn();
    shellRoot().addEventListener('focusout', focusout);
    button.remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(focusout).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(panel);
    shellRoot().removeEventListener('focusout', focusout);
    host.remove();
  });

  it('does not reopen the panel sheet when a removed panel comes back', async () => {
    const { rerender } = setup({ narrow: true });
    await tick();
    const toggle = screen.getByRole('button', { name: 'Toggle details panel' });
    toggle.focus();
    await openSheet();
    expect(document.activeElement).toBe(document.querySelector('aside'));
    await rerender({ withPanel: false });
    await tick();
    await Promise.resolve();
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
    await rerender({ withPanel: true });
    await tick();
    await Promise.resolve();
    expect(document.querySelector<HTMLElement>('aside')!.hidden).toBe(true);
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
    expect((screen.getByRole('main') as HTMLElement & { inert: boolean }).inert).toBe(false);
    expect(document.activeElement).not.toBe(document.querySelector('aside'));
  });

  it('moves focus to main when the sidebar holding it is removed on a wide screen', async () => {
    const { rerender } = setup();
    await tick();
    screen.getByRole('link', { name: 'Projects' }).focus();
    await rerender({ withSidebar: false });
    await tick();
    await Promise.resolve();
    expect(document.querySelector('[data-uifn-shell-part="sidebar"]')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('opens no overlay for a custom sidebar snippet without <Sidebar>', async () => {
    const { layout } = parts({ narrow: true, customSidebar: true });
    await tick();
    layout.setSidebarOverlayOpen(true);
    await tick();
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeNull();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    expect((screen.getByRole('main') as HTMLElement & { inert: boolean }).inert).toBe(false);
    const home = screen.getByRole('link', { name: 'Home' });
    home.focus();
    const event = tab(home);
    expect(event.defaultPrevented).toBe(false);
  });

  it('shows no sidebar toggle on narrow screens for a custom sidebar snippet', async () => {
    const { media } = parts({ narrow: true, customSidebar: true });
    await tick();
    expect(screen.queryByRole('button', { name: 'Toggle sidebar' })).toBeNull();
    media.set(false);
    await tick();
    expect(sidebarToggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('moves focus to main when switching to a custom sidebar removes the focused toggle', async () => {
    const { rerender } = parts({ narrow: true });
    await tick();
    sidebarToggle().focus();
    await rerender({ customSidebar: true });
    await tick();
    await Promise.resolve();
    expect(screen.queryByRole('button', { name: 'Toggle sidebar' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  async function openOverlayFromToggle(options: Parameters<typeof parts>[0] = {}) {
    const result = parts({ narrow: true, ...options });
    await tick();
    const toggle = sidebarToggle();
    await fireEvent.click(toggle);
    await tick();
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    return { ...result, toggle };
  }

  async function expectEscapeReturnsTo(toggle: HTMLElement) {
    // The overlay, the toggle and its focus-return target survive the swap.
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    expect(sidebarToggle()).toBe(toggle);
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    nav.focus();
    await fireEvent.keyDown(nav, { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    expect(document.activeElement).toBe(toggle);
  }

  it('returns focus to the toggle after the <Sidebar> is re-keyed while the overlay is open', async () => {
    const key = createReactiveCounter();
    const { toggle } = await openOverlayFromToggle({ sidebarKey: { get value() { return key.count; } } });
    const before = sidebarRoot();
    key.count += 1;
    await tick();
    await Promise.resolve();
    await tick();
    expect(sidebarRoot()).not.toBe(before);
    await expectEscapeReturnsTo(toggle);
  });

  /** Blurs the focused element, presses Escape on the open overlay and returns where focus went once it closed. */
  async function blurAndEscape() {
    (document.activeElement as HTMLElement).blur();
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    return document.activeElement;
  }

  it('returns focus to the toggle when an update lands between a sidebar unregistering and its replacement registering', async () => {
    // A custom sidebar snippet registered from the test stands in for <Sidebar>, so the swap's two halves can be run
    // with an update between them, an order the framework may use for some replacements.
    let shell: ShellContext | undefined;
    parts({ narrow: true, customSidebar: true, oncontext: (context) => { shell = context; } });
    let unregister = shell!.registerSidebar();
    await tick();
    await fireEvent.click(sidebarToggle());
    await tick();
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    unregister();
    flushSync();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    unregister = shell!.registerSidebar();
    await tick();
    await Promise.resolve();
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    // Without a <Sidebar> the reopened overlay has no navigation to focus, and focus left on the now inert main stays
    // put; with one, focus is in its navigation. Either way focus inside the overlay returns to the opener.
    // The toggle was rendered again while no sidebar was registered; focus goes to the one now shown.
    expect(await blurAndEscape()).toBe(sidebarToggle());
    unregister();
    flushSync();
  });

  it('moves focus to main and forgets the opener when the <Sidebar> under the open overlay goes away', async () => {
    const { rerender, layout } = await openOverlayFromToggle();
    await rerender({ customSidebar: true });
    await tick();
    await Promise.resolve();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    expect((screen.getByRole('main') as HTMLElement & { inert: boolean }).inert).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('main'));
    // Closing the layout's overlay drops the kept opener, so a later <Sidebar> opened by the layout doesn't use it.
    layout.setSidebarOverlayOpen(false);
    await rerender({ customSidebar: false });
    await tick();
    screen.getByRole('main').focus();
    layout.setSidebarOverlayOpen(true);
    await tick();
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  /** Opens the overlay from a button in main that stays mounted, then removes the last <Sidebar>. */
  async function removeSidebarUnderOpenerInMain(beforeRemove: () => void = () => {}) {
    let shell: ShellContext | undefined;
    const { rerender } = parts({ narrow: true, oncontext: (context) => { shell = context; } });
    await tick();
    const opener = document.createElement('button');
    screen.getByRole('main').append(opener);
    opener.focus();
    shell!.toggleSidebar(opener);
    await tick();
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
    beforeRemove();
    await rerender({ customSidebar: true });
    await tick();
    await Promise.resolve();
    return { rerender, opener };
  }

  /** Brings the <Sidebar> back, presses Escape on the reopened overlay and returns where focus went. */
  async function reopenAndEscape(rerender: (props: { customSidebar: boolean }) => Promise<void>) {
    await rerender({ customSidebar: false });
    await tick();
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(shellRoot().hasAttribute('data-sidebar-overlay')).toBe(false);
    return document.activeElement;
  }

  it('returns focus to an opener in main when the last <Sidebar> under the open overlay goes away', async () => {
    const { opener } = await removeSidebarUnderOpenerInMain();
    expect(document.activeElement).toBe(opener);
  });

  it('returns focus to the toggle when the shell\'s own fallback to main is queued before the overlay closes', async () => {
    const { layout, toggle } = await openOverlayFromToggle();
    const nav = screen.getByRole('navigation', { name: 'Primary' });
    nav.focus();
    // One update leaves focus in a hidden part, which queues the shell's fallback to main; a second one closes the
    // overlay before that fallback runs.
    sidebarRoot().hidden = true;
    layout.setTopBarMode('minimal');
    flushSync();
    layout.setSidebarOverlayOpen(false);
    flushSync();
    await tick();
    await Promise.resolve();
    sidebarRoot().hidden = false;
    expect(document.activeElement).toBe(toggle);
  });

  it('returns focus to the latest opener when two overlay closes are queued before either return runs', async () => {
    let shell: ShellContext | undefined;
    const { layout } = parts({ narrow: true, oncontext: (context) => { shell = context; } });
    await tick();
    const main = screen.getByRole('main');
    const [first, second] = ['First', 'Second'].map((label) => Object.assign(document.createElement('button'), { textContent: label }));
    main.append(first, second);
    first.focus();
    shell!.toggleSidebar(first);
    flushSync();
    layout.setSidebarOverlayOpen(false);
    flushSync();
    second.focus();
    shell!.toggleSidebar(second);
    flushSync();
    layout.setSidebarOverlayOpen(false);
    flushSync();
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(second);
  });

  it('leaves focus on main that content mounted in the same update moved it to, not on the opener', async () => {
    // Content mounted with the <Sidebar>'s removal, such as the next page, moves focus to main before the shell's
    // queued focus return runs. The observer's callback is queued by the DOM change, ahead of the shell's effects.
    const observer = new MutationObserver(() => {
      observer.disconnect();
      screen.getByRole('main').focus();
    });
    const { rerender } = await removeSidebarUnderOpenerInMain(() => {
      observer.observe(shellRoot(), { childList: true, subtree: true });
    });
    observer.disconnect();
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(await reopenAndEscape(rerender)).toBe(screen.getByRole('main'));
  });

  it('leaves focus on main the app moved it to while the <Sidebar> was gone, not on the kept opener', async () => {
    const { rerender, opener } = await removeSidebarUnderOpenerInMain();
    expect(document.activeElement).toBe(opener);
    // The app moves focus to main on purpose, as on navigation, and the next page has a <Sidebar> again.
    screen.getByRole('main').focus();
    expect(await reopenAndEscape(rerender)).toBe(screen.getByRole('main'));
  });

  it('returns focus to the kept opener while focus is still where the shell left it during the gap', async () => {
    const { rerender, opener } = await removeSidebarUnderOpenerInMain();
    expect(document.activeElement).toBe(opener);
    expect(await reopenAndEscape(rerender)).toBe(opener);
  });

  it('returns focus to the re-rendered toggle when focus is still on main where the shell left it', async () => {
    const { rerender } = await openOverlayFromToggle();
    await rerender({ customSidebar: true });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(await reopenAndEscape(rerender)).toBe(sidebarToggle());
  });

  it('returns focus to a control outside the shell that was focused before the <Sidebar> went away and brought it back', async () => {
    const { rerender } = await openOverlayFromToggle();
    const outside = Object.assign(document.createElement('button'), { textContent: 'Outside' });
    document.body.append(outside);
    try {
      outside.focus();
      await rerender({ customSidebar: true });
      await tick();
      await Promise.resolve();
      // The shell didn't move focus: it was not in the overlay.
      expect(document.activeElement).toBe(outside);
      expect(await reopenAndEscape(rerender)).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it('does not count focus a handler on main sent elsewhere as where the shell left it', async () => {
    const { rerender } = await openOverlayFromToggle();
    const outside = Object.assign(document.createElement('button'), { textContent: 'Outside' });
    document.body.append(outside);
    const redirect = () => outside.focus();
    screen.getByRole('main').addEventListener('focus', redirect, { once: true });
    try {
      // The toggle goes with the <Sidebar>, so the shell falls back to main, whose handler moves focus on.
      await rerender({ customSidebar: true });
      await tick();
      await Promise.resolve();
      expect(document.activeElement).toBe(outside);
      expect(await reopenAndEscape(rerender)).toBe(outside);
    } finally {
      screen.getByRole('main').removeEventListener('focus', redirect);
      outside.remove();
    }
  });

  it('returns focus to the kept opener when a handler on main brings a <Sidebar> back during the shell\'s focus move', async () => {
    let shell: ShellContext | undefined;
    parts({ narrow: true, customSidebar: true, oncontext: (context) => { shell = context; } });
    let unregister = shell!.registerSidebar();
    await tick();
    await fireEvent.click(sidebarToggle());
    await tick();
    const main = screen.getByRole('main');
    const remount = () => {
      unregister = shell!.registerSidebar();
      flushSync();
    };
    main.addEventListener('focus', remount, { once: true });
    try {
      // The toggle goes with the sidebar, so the shell falls back to main, whose handler registers one again at once.
      unregister();
      flushSync();
      await tick();
      await Promise.resolve();
      expect(shellRoot().dataset.sidebarOverlay).toBe('open');
      expect(await blurAndEscape()).toBe(sidebarToggle());
    } finally {
      main.removeEventListener('focus', remount);
      unregister();
      flushSync();
    }
  });

  it('returns focus to a control that brought a removed <Sidebar> back, not to the old opener', async () => {
    const { rerender } = await openOverlayFromToggle();
    await rerender({ customSidebar: true });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(screen.getByRole('main'));
    const restore = document.createElement('button');
    screen.getByRole('main').append(restore);
    restore.focus();
    await rerender({ customSidebar: false });
    await tick();
    expect(shellRoot().dataset.sidebarOverlay).toBe('open');
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(restore);
  });

  it('returns focus only to the toggle instance that opened the overlay', async () => {
    let shell: ShellContext | undefined;
    parts({ narrow: true, customSidebar: true, oncontext: (context) => { shell = context; } });
    const unregister = shell!.registerSidebar();
    await tick();
    const toggle = sidebarToggle();
    const token = toggle.dataset.uifnShellOpener!;
    expect(token).toBeTruthy();
    const main = screen.getByRole('main');
    // Neither a toggle that was already there, nor one added later, nor a nested shell's part with the same token is
    // the opener's new button.
    const before = Object.assign(document.createElement('button'), { textContent: 'Before' });
    before.dataset.uifnShellOpener = 'another-toggle';
    const nested = document.createElement('div');
    nested.dataset.uifnShell = 'root';
    nested.innerHTML = `<button data-uifn-shell-opener="${token}">Nested</button>`;
    main.append(before, nested);
    toggle.focus();
    await fireEvent.click(toggle);
    await tick();
    toggle.remove();
    const after = Object.assign(document.createElement('button'), { textContent: 'After' });
    after.dataset.uifnShellOpener = 'added-toggle';
    main.append(after);
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(main);
    unregister();
    flushSync();
  });

  it('does not stand in for a removed opener that belonged to a nested shell', async () => {
    const { layout } = parts({ narrow: true });
    await tick();
    const nested = document.createElement('div');
    nested.dataset.uifnShell = 'root';
    // The nested shell's toggle carries the same token as this shell's toggle, as separate apps' ids can.
    nested.innerHTML = `<button data-uifn-shell-opener="${sidebarToggle().dataset.uifnShellOpener}">Nested</button>`;
    screen.getByRole('main').append(nested);
    nested.querySelector('button')!.focus();
    layout.setSidebarOverlayOpen(true);
    await tick();
    nested.remove();
    await fireEvent.keyDown(shellRoot(), { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('stops watching a shadow root once its component leaves the open overlay', async () => {
    const { panel, host, inner } = await focusInShadowComponent();
    const removeListener = vi.spyOn(inner, 'removeEventListener');
    host.remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(removeListener).toHaveBeenCalledWith('focusin', expect.any(Function));
    expect(document.activeElement).toBe(panel);
  });

  it('ignores changes in a watched shadow root after its component moves out of the shell', async () => {
    const { panel, host, inner } = await focusInShadowComponent();
    const portal = document.createElement('div');
    const outside = document.createElement('button');
    document.body.append(portal, outside);
    portal.append(host);
    await Promise.resolve();
    await Promise.resolve();
    outside.focus();
    outside.remove();
    (document.activeElement as HTMLElement | null)?.blur();
    inner.append(document.createElement('span'));
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).not.toBe(panel);
    portal.remove();
  });

  it('ignores a watched component that moved out of the shell through another shadow root', async () => {
    const { panel, host, inner } = await focusInShadowComponent();
    const stopover = document.createElement('div');
    const stopoverRoot = stopover.attachShadow({ mode: 'open' });
    panel.append(stopover);
    stopoverRoot.append(host);
    await Promise.resolve();
    const portal = document.createElement('div');
    document.body.append(portal);
    portal.append(host);
    await Promise.resolve();
    await Promise.resolve();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    outside.remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(document.body);
    inner.append(document.createElement('span'));
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).not.toBe(panel);
    for (const element of [stopover, portal]) element.remove();
  });

  it('brings focus back when a component hides the wrapper around the slot holding the focused control', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    const wrapper = document.createElement('div');
    wrapper.append(document.createElement('slot'));
    inner.append(wrapper);
    const button = document.createElement('button');
    host.append(button);
    panel.append(host);
    await Promise.resolve();
    button.focus();
    expect(document.activeElement).toBe(button);
    wrapper.hidden = true;
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(panel);
    host.remove();
  });

  it('places a frame before a component whose shadow root uses a positive tabindex', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const frame = document.createElement('iframe');
    const host = document.createElement('div');
    const inner = host.attachShadow({ mode: 'open' });
    inner.innerHTML = '<button type="button" tabindex="1">A</button><button type="button">B</button>';
    const [first, second] = Array.from(inner.querySelectorAll('button'));
    panel.append(frame, host);
    const close = screen.getByRole('button', { name: 'Close details' });
    close.focus();
    tab(close);
    expect(document.activeElement).toBe(frame);
    expect(frame.hasAttribute('tabindex')).toBe(false);
    tab(frame);
    expect(inner.activeElement).toBe(first);
    tab(first);
    expect(inner.activeElement).toBe(second);
    for (const element of [frame, host]) element.remove();
  });

  it('skips a frame that CSS hides without the tabindex used to order it', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const style = document.createElement('style');
    style.textContent = 'iframe[data-pending]:not([tabindex]) { visibility: hidden; }';
    document.head.append(style);
    const frame = document.createElement('iframe');
    frame.dataset.pending = '';
    const after = document.createElement('button');
    panel.append(frame, after);
    const close = screen.getByRole('button', { name: 'Close details' });
    close.focus();
    tab(close);
    expect(document.activeElement).toBe(after);
    for (const element of [frame, after, style]) element.remove();
  });

  it('skips a frame inside a component host with a negative tabindex', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const host = document.createElement('div');
    host.tabIndex = -1;
    host.attachShadow({ mode: 'open' }).append(document.createElement('iframe'));
    const after = document.createElement('button');
    panel.append(host, after);
    const close = screen.getByRole('button', { name: 'Close details' });
    close.focus();
    tab(close);
    expect(document.activeElement).toBe(after);
    for (const element of [host, after]) element.remove();
  });

  it('brings focus back into the overlay when a control is removed inside a nested shadow root', async () => {
    setup({ narrow: true });
    await tick();
    const panel = await openSheet();
    const host = document.createElement('div');
    const outer = host.attachShadow({ mode: 'open' });
    const outerButton = document.createElement('button');
    const nestedHost = document.createElement('div');
    const nested = nestedHost.attachShadow({ mode: 'open' });
    const wrapper = document.createElement('div');
    const nestedButton = document.createElement('button');
    wrapper.append(nestedButton);
    nested.append(wrapper);
    outer.append(outerButton, nestedHost);
    panel.append(host);
    await Promise.resolve();
    await Promise.resolve();
    outerButton.focus();
    nestedButton.focus();
    expect(nested.activeElement).toBe(nestedButton);
    nestedButton.remove();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(panel);
    host.remove();
  });

  it('opens the overlay over a <Sidebar> the shell renders', async () => {
    const { layout } = parts({ narrow: true });
    await tick();
    layout.setSidebarOverlayOpen(true);
    await tick();
    expect(document.querySelector('[data-uifn-shell-part="scrim"]')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('navigation', { name: 'Primary' }));
  });

  it('keeps the caller name, tooltip, role and labelling where the computed ones do not apply', async () => {
    const { layout } = parts();
    await tick();
    const search = screen.getByRole('link', { name: 'Search everything' });
    expect(search.getAttribute('title')).toBe('Find anything');
    expect(screen.getByRole('link', { name: 'Inbox, 2 new' })).toBeTruthy();
    const settings = screen.getByRole('button', { name: 'App settings' });
    expect(settings.getAttribute('title')).toBe('Preferences');
    const [plain, labelled] = Array.from(document.querySelectorAll('[data-uifn-shell-part="sidebar-section"]'));
    expect(plain.getAttribute('role')).toBe('list');
    expect(plain.getAttribute('aria-labelledby')).toBe('tools-heading');
    expect(labelled.getAttribute('role')).toBe('group');
    expect(labelled.getAttribute('aria-labelledby')).not.toBe('tools-heading');
    layout.toggleSidebar();
    await tick();
    expect(search.getAttribute('title')).toBe('Search');
  });

  it('runs a sidebar toggle click handler first and lets it keep the state', async () => {
    const onSidebarToggleClick = vi.fn((event: MouseEvent) => event.preventDefault());
    const { layout } = parts({ onSidebarToggleClick });
    await tick();
    await fireEvent.click(sidebarToggle());
    expect(onSidebarToggleClick).toHaveBeenCalledTimes(1);
    expect(layout.state.sidebar).toBe('open');
    expect(sidebarToggle().getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps the default sidebar width when options set other sidebar fields', async () => {
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    render(OwnLayout, { props: { options: { sidebar: { minWidth: 200 } } } });
    await tick();
    expect(shellRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('232px');
  });
});

describe('AppShell pending focus returns', () => {
  it('carries a pending sidebar opener into a panel sheet opened without a trigger', async () => {
    let shell: ShellContext | undefined;
    const { layout } = setup({ narrow: true, oncontext: (context) => { shell = context; } });
    await tick();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    shell!.toggleSidebar(outside);
    flushSync();
    layout.setSidebarOverlayOpen(false);
    flushSync();
    (document.activeElement as HTMLElement | null)?.blur();
    shell!.togglePanel();
    flushSync();
    await Promise.resolve();
    expect(document.querySelector('aside')!.hasAttribute('data-sheet')).toBe(true);
    await fireEvent.keyDown(document.querySelector('aside')!, { key: 'Escape' });
    await tick();
    await Promise.resolve();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('returns a pending focus to its opener when the shell unmounts with an overlay reopened', async () => {
    let shell: ShellContext | undefined;
    const { layout, unmount } = setup({ narrow: true, oncontext: (context) => { shell = context; } });
    await tick();
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    shell!.toggleSidebar(outside);
    flushSync();
    layout.setSidebarOverlayOpen(false);
    flushSync();
    layout.setSidebarOverlayOpen(true);
    flushSync();
    unmount();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
