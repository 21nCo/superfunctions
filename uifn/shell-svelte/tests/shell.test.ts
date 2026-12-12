// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import { createShellLayout, type ShellLayoutOptions } from '@uifn/shell';
import ShellHarness from './fixtures/ShellHarness.svelte';

afterEach(() => cleanup());

function viewport(narrow: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    matches: narrow,
    addEventListener: (_type: 'change', listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: 'change', listener: () => void) => listeners.delete(listener),
  };
  return {
    matchMedia: () => media,
    set(next: boolean) {
      media.matches = next;
      for (const listener of listeners) listener();
    },
  };
}

function setup(options: { narrow?: boolean; layout?: ShellLayoutOptions; rightPanel?: boolean; withPanel?: boolean; withSidebar?: boolean; onItemClick?: (event: MouseEvent) => void; topBarMode?: 'full' | 'minimal' } = {}) {
  const media = viewport(options.narrow ?? false);
  const layout = createShellLayout({ ...(options.rightPanel === false ? {} : { rightPanel: {} }), ...options.layout, matchMedia: media.matchMedia });
  const result = render(ShellHarness, {
    layout,
    withPanel: options.withPanel,
    withSidebar: options.withSidebar,
    onItemClick: options.onItemClick,
    topBarMode: options.topBarMode,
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

  it('creates and destroys its own layout when none is given', async () => {
    const { default: OwnLayout } = await import('./fixtures/OwnLayoutHarness.svelte');
    const { unmount } = render(OwnLayout);
    await tick();
    expect(sidebarRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('');
    expect(shellRoot().style.getPropertyValue('--uifn-shell-sidebar-width')).toBe('232px');
    unmount();
  });
});
