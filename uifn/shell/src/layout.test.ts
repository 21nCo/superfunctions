import { createMemoryProfileStorage } from '@uifn/theme';
import { describe, expect, it, vi } from 'vitest';
import { createShellLayout, SHELL_LAYOUT_STORAGE_KEY } from './layout';

function viewport(initiallyNarrow = false, registration: 'modern' | 'add-only' | 'legacy-pair' = 'modern') {
  let matches = initiallyNarrow;
  const active = new Set<() => void>();
  const add = (listener: () => void) => { active.add(listener); };
  const remove = (listener: () => void) => { active.delete(listener); };
  const media = {
    get matches() { return matches; },
    addEventListener(_type: 'change', listener: () => void) { add(listener); },
    removeEventListener: registration === 'modern'
      ? (_type: 'change', listener: () => void) => { remove(listener); }
      : undefined,
    addListener: registration === 'legacy-pair' ? add : undefined,
    removeListener: registration === 'legacy-pair' ? remove : undefined,
  };

  return {
    matchMedia: vi.fn(() => media),
    setNarrow(narrow: boolean) {
      matches = narrow;
      for (const listener of active) listener();
    },
    get listenerCount() { return active.size; },
  };
}

describe('createShellLayout', () => {
  it('toggles, collapses, and hides the desktop sidebar', () => {
    const layout = createShellLayout();
    expect(layout.state).toMatchObject({ sidebar: 'open', sidebarWidth: 256, narrow: false, sidebarOverlayOpen: false });
    layout.toggleSidebar();
    expect(layout.state.sidebar).toBe('collapsed');
    layout.setSidebarMode('hidden');
    expect(layout.state.sidebar).toBe('hidden');
    layout.toggleSidebar();
    expect(layout.state.sidebar).toBe('open');
  });

  it('rounds and clamps pointer widths and supports keyboard resize steps', () => {
    const layout = createShellLayout({ sidebar: { width: 500, minWidth: 180, maxWidth: 330 } });
    expect(layout.sidebarWidthBounds).toEqual({ min: 180, max: 330 });
    expect(layout.state.sidebarWidth).toBe(330);

    layout.resizeSidebar(239.7);
    expect(layout.state.sidebarWidth).toBe(240);
    expect(layout.resizeSidebarByKey('ArrowRight')).toBe(true);
    expect(layout.state.sidebarWidth).toBe(256);
    expect(layout.resizeSidebarByKey('ArrowLeft', true)).toBe(true);
    expect(layout.state.sidebarWidth).toBe(192);
    layout.resizeSidebarByKey('ArrowLeft', true);
    layout.resizeSidebar(Number.NaN);
    expect(layout.state.sidebarWidth).toBe(180);
    expect(layout.resizeSidebarByKey('Enter')).toBe(false);
    layout.resizeSidebarByKey('ArrowLeft', false, 'rtl');
    expect(layout.state.sidebarWidth).toBe(196);
    layout.resizeSidebarByKey('ArrowRight', true, 'rtl');
    expect(layout.state.sidebarWidth).toBe(180);
  });

  it('tracks the optional right panel and top bar mode', () => {
    const layout = createShellLayout({ rightPanel: { open: true }, topBar: 'minimal' });
    expect(layout.state).toMatchObject({ rightPanelOpen: true, topBar: 'minimal' });
    layout.setRightPanelOpen(false);
    layout.setTopBarMode('full');
    expect(layout.state).toMatchObject({ rightPanelOpen: false, topBar: 'full' });
    const withoutPanel = createShellLayout();
    withoutPanel.setRightPanelOpen(true);
    expect(withoutPanel.state.rightPanelOpen).toBe(false);
    expect(withoutPanel.hasRightPanel).toBe(false);
    expect(layout.hasRightPanel).toBe(true);
  });

  it.each([640, 640.4])('uses a viewport overlay below %s CSS pixels', (narrow) => {
    const media = viewport();
    const layout = createShellLayout({ matchMedia: media.matchMedia, narrow, sidebar: { mode: 'collapsed' } });
    expect(media.matchMedia).toHaveBeenCalledWith(`(width < ${narrow}px)`);
    layout.setSidebarOverlayOpen(true);
    expect(layout.state.sidebarOverlayOpen).toBe(false);

    media.setNarrow(true);
    layout.toggleSidebar();
    expect(layout.state).toMatchObject({ sidebar: 'collapsed', narrow: true, sidebarOverlayOpen: true });
    layout.onNavigate();
    expect(layout.state.sidebarOverlayOpen).toBe(false);
    layout.toggleSidebar();
    expect(layout.onEscape()).toBe(true);
    expect(layout.onEscape()).toBe(false);

    layout.toggleSidebar();
    media.setNarrow(false);
    expect(layout.state).toMatchObject({ sidebar: 'collapsed', narrow: false, sidebarOverlayOpen: false });
    media.setNarrow(true);
    expect(layout.state.sidebarOverlayOpen).toBe(false);
    layout.setSidebarMode('hidden');
    layout.toggleSidebar();
    expect(layout.state).toMatchObject({ sidebar: 'hidden', sidebarOverlayOpen: true });
    layout.onNavigate();
    expect(layout.state).toMatchObject({ sidebar: 'hidden', sidebarOverlayOpen: false });
  });

  it('round-trips preferences without persisting the viewport or overlay', () => {
    const storage = createMemoryProfileStorage();
    const media = viewport(true);
    const options = { storage, rightPanel: {}, matchMedia: media.matchMedia };
    const layout = createShellLayout(options);

    layout.setSidebarMode('collapsed');
    layout.resizeSidebar(320);
    layout.setRightPanelOpen(true);
    layout.setTopBarMode('minimal');
    const stored = storage.get(SHELL_LAYOUT_STORAGE_KEY);
    layout.toggleSidebar();
    expect(storage.get(SHELL_LAYOUT_STORAGE_KEY)).toBe(stored);

    const restored = createShellLayout(options);
    expect(restored.state).toEqual({
      sidebar: 'collapsed',
      sidebarWidth: 320,
      rightPanelOpen: true,
      topBar: 'minimal',
      narrow: true,
      sidebarOverlayOpen: false,
    });
  });

  it('preserves the panel preference when a shell does not offer a panel', () => {
    const storage = createMemoryProfileStorage();
    const withPanel = createShellLayout({ storage, rightPanel: {} });
    withPanel.setRightPanelOpen(true);
    const withoutPanel = createShellLayout({ storage });
    withoutPanel.resizeSidebar(310);
    expect(withoutPanel.state.rightPanelOpen).toBe(false);
    expect(createShellLayout({ storage, rightPanel: {} }).state).toMatchObject({
      sidebarWidth: 310, rightPanelOpen: true,
    });
  });

  it('lets a newly available panel use its own default', () => {
    const storage = createMemoryProfileStorage();
    createShellLayout({ storage }).resizeSidebar(310);
    expect(createShellLayout({ storage, rightPanel: { open: true } }).state.rightPanelOpen).toBe(true);
  });

  it.each([
    ['malformed JSON', 'not a layout'],
    ['unrecognized version', JSON.stringify({ version: 2, sidebar: 'hidden' })],
    ['invalid fields', JSON.stringify({
      version: 1,
      sidebar: 'invalid',
      sidebarWidth: -20,
      rightPanelOpen: 'invalid',
      topBar: 'invalid',
      narrow: true,
      sidebarOverlayOpen: true,
    })],
  ])('falls back to defaults for %s in storage', (_description, raw) => {
    const storage = createMemoryProfileStorage();
    storage.set('example-shell', raw);
    const layout = createShellLayout({
      storage, storageKey: 'example-shell', sidebar: { mode: 'collapsed', width: 290 },
      rightPanel: { open: true }, topBar: 'minimal',
    });
    expect(layout.state).toEqual({
      sidebar: 'collapsed', sidebarWidth: 290, rightPanelOpen: true,
      topBar: 'minimal', narrow: false, sidebarOverlayOpen: false,
    });
  });

  it('preserves valid saved fields when repairing another field', () => {
    const storage = createMemoryProfileStorage();
    storage.set(SHELL_LAYOUT_STORAGE_KEY, JSON.stringify({
      version: 1, sidebar: 'collapsed', sidebarWidth: 'unknown', topBar: 'minimal',
    }));
    const layout = createShellLayout({ storage });
    expect(layout.state).toMatchObject({ sidebar: 'collapsed', sidebarWidth: 256, topBar: 'minimal' });
  });

  it('keeps a newer stored record intact when preferences change', () => {
    const storage = createMemoryProfileStorage();
    const newer = JSON.stringify({ version: 2, sidebar: 'hidden', extra: 'example-setting' });
    storage.set(SHELL_LAYOUT_STORAGE_KEY, newer);
    const layout = createShellLayout({ storage });

    expect(layout.state.sidebar).toBe('open');
    layout.resizeSidebar(310);
    expect(layout.state.sidebarWidth).toBe(310);
    expect(storage.get(SHELL_LAYOUT_STORAGE_KEY)).toBe(newer);
  });

  it('merges pending preferences after storage recovers', () => {
    const memory = createMemoryProfileStorage();
    createShellLayout({ storage: memory, rightPanel: {} }).setRightPanelOpen(true);
    let readable = false;
    const shell = createShellLayout({ storage: { ...memory, get: key => readable ? memory.get(key) : undefined } });

    shell.resizeSidebar(310);
    expect(shell.state.sidebarWidth).toBe(310);
    expect(JSON.parse(memory.get(SHELL_LAYOUT_STORAGE_KEY)!).sidebarWidth).toBeUndefined();

    readable = true;
    shell.setTopBarMode('minimal');
    expect(createShellLayout({ storage: memory, rightPanel: {} }).state).toMatchObject({
      sidebarWidth: 310, rightPanelOpen: true, topBar: 'minimal',
    });
  });

  it('keeps working when storage throws', () => {
    const unavailable = () => { throw new Error('test storage unavailable'); };
    const layout = createShellLayout({ storage: { get: unavailable, set: unavailable, remove: unavailable } });
    layout.resizeSidebar(318);
    expect(layout.state.sidebarWidth).toBe(318);
  });

  it('does not notify later subscribers with a stale layout after a reentrant resize', () => {
    const layout = createShellLayout();
    const widths: number[] = [];
    layout.subscribe(state => {
      if (state.sidebarWidth === 300) layout.resizeSidebar(320);
    });
    layout.subscribe(state => { widths.push(state.sidebarWidth); });

    layout.resizeSidebar(300);
    expect(widths).toEqual([256, 320]);
  });

  it('notifies later subscribers when an earlier subscriber throws', () => {
    const layout = createShellLayout();
    const failure = new Error('test layout listener failure');
    const listener = vi.fn();
    layout.subscribe(state => {
      if (state.sidebarWidth === 300) throw failure;
    });
    layout.subscribe(listener);

    expect(() => layout.resizeSidebar(300)).toThrow(failure);
    expect(listener).toHaveBeenLastCalledWith(layout.state);
    expect(layout.state.sidebarWidth).toBe(300);
  });

  it('unsubscribes while the layout stays active', () => {
    const layout = createShellLayout();
    const listener = vi.fn();
    const release = layout.subscribe(listener);
    release();
    layout.resizeSidebar(290);
    expect(layout.state.sidebarWidth).toBe(290);
    expect(listener).toHaveBeenCalledOnce();
  });

  it.each(['modern', 'add-only', 'legacy-pair'] as const)('stops notifying live subscribers on destroy with a %s media source', (registration) => {
    const media = viewport(false, registration);
    const layout = createShellLayout({ matchMedia: media.matchMedia });
    const listener = vi.fn();
    layout.subscribe(listener);
    expect(listener).toHaveBeenCalledOnce();
    const first = layout.state;
    expect(Object.isFrozen(first)).toBe(true);
    layout.resizeSidebar(290);
    expect(first.sidebarWidth).toBe(256);
    expect(listener).toHaveBeenCalledTimes(2);
    layout.resizeSidebar(290);
    media.setNarrow(true);
    expect(layout.state.narrow).toBe(true);

    expect(media.listenerCount).toBe(1);
    layout.destroy();
    media.setNarrow(false);
    layout.resizeSidebar(310);
    expect(media.listenerCount).toBe(registration === 'add-only' ? 1 : 0);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(layout.state).toMatchObject({ narrow: true, sidebarWidth: 290 });
  });
});
