import { clampRangeValue } from '@uifn/core/algorithms';
import type { AppearanceProfileStorage, ThemeDirection, ThemePreferenceEnvironment } from '@uifn/theme';

export type SidebarMode = 'open' | 'collapsed' | 'hidden';
export type TopBarMode = 'full' | 'minimal';

export interface ShellLayoutState {
  readonly sidebar: SidebarMode;
  readonly sidebarWidth: number;
  readonly rightPanelOpen: boolean;
  readonly topBar: TopBarMode;
  readonly narrow: boolean;
  readonly sidebarOverlayOpen: boolean;
}

export interface ShellLayoutOptions {
  sidebar?: {
    mode?: SidebarMode;
    width?: number;
    minWidth?: number;
    maxWidth?: number;
  };
  rightPanel?: { open?: boolean };
  topBar?: TopBarMode;
  narrow?: number;
  storage?: AppearanceProfileStorage;
  storageKey?: string;
  matchMedia?: ThemePreferenceEnvironment['matchMedia'];
}

export interface ShellLayout {
  readonly state: ShellLayoutState;
  readonly sidebarWidthBounds: Readonly<{ min: number; max: number }>;
  subscribe(listener: (state: ShellLayoutState) => void): () => void;
  setSidebarMode(mode: SidebarMode): void;
  toggleSidebar(): void;
  resizeSidebar(width: number): void;
  resizeSidebarByKey(key: string, shiftKey?: boolean, direction?: ThemeDirection): boolean;
  setSidebarOverlayOpen(open: boolean): void;
  setRightPanelOpen(open: boolean): void;
  setTopBarMode(mode: TopBarMode): void;
  onNavigate(): void;
  onEscape(): boolean;
  destroy(): void;
}

export const SHELL_LAYOUT_STORAGE_KEY = 'uifn.shell.layout';
const storageVersion = 1;

function positivePixels(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.round(value)
    : undefined;
}

function isSidebarMode(value: unknown): value is SidebarMode {
  return value === 'open' || value === 'collapsed' || value === 'hidden';
}

function isTopBarMode(value: unknown): value is TopBarMode {
  return value === 'full' || value === 'minimal';
}

function readStoredLayout(storage: AppearanceProfileStorage | undefined, key: string): Partial<Record<keyof ShellLayoutState, unknown>> {
  try {
    const raw = storage?.get(key);
    if (raw == null) return {};
    const parsed = JSON.parse(raw);
    return parsed?.version === storageVersion ? parsed : {};
  } catch {
    return {};
  }
}

export function createShellLayout(options: ShellLayoutOptions = {}): ShellLayout {
  const min = positivePixels(options.sidebar?.minWidth) ?? 160;
  const max = Math.max(min, positivePixels(options.sidebar?.maxWidth) ?? 480);
  const sidebarWidthBounds = Object.freeze({ min, max });
  const clampWidth = (width: number) => clampRangeValue(Math.round(width), min, max);
  const defaultWidth = positivePixels(options.sidebar?.width) ?? 256;
  const defaultSidebar = isSidebarMode(options.sidebar?.mode) ? options.sidebar.mode : 'open';
  const defaultTopBar = isTopBarMode(options.topBar) ? options.topBar : 'full';
  const narrowBreakpoint = positivePixels(options.narrow) ?? 768;
  const matchMedia = options.matchMedia ?? globalThis.matchMedia?.bind(globalThis);
  const media = matchMedia?.(`(width < ${narrowBreakpoint}px)`);
  const storageKey = options.storageKey ?? SHELL_LAYOUT_STORAGE_KEY;
  const stored = readStoredLayout(options.storage, storageKey);
  const hasRightPanel = options.rightPanel !== undefined;
  const defaultPanelOpen = options.rightPanel?.open === true;
  const savedPanelOpen = typeof stored.rightPanelOpen === 'boolean' ? stored.rightPanelOpen : undefined;
  const listeners = new Set<(state: ShellLayoutState) => void>();

  let destroyed = false;
  let state: ShellLayoutState = Object.freeze({
    sidebar: isSidebarMode(stored.sidebar) ? stored.sidebar : defaultSidebar,
    sidebarWidth: clampWidth(positivePixels(stored.sidebarWidth) ?? defaultWidth),
    rightPanelOpen: hasRightPanel && (savedPanelOpen ?? defaultPanelOpen),
    topBar: isTopBarMode(stored.topBar) ? stored.topBar : defaultTopBar,
    narrow: media?.matches ?? false,
    sidebarOverlayOpen: false,
  });

  function apply(change: Partial<ShellLayoutState>, persist = false): boolean {
    if (destroyed || Object.entries(change).every(([key, value]) => state[key as keyof ShellLayoutState] === value)) {
      return false;
    }

    state = Object.freeze({ ...state, ...change });
    if (persist && options.storage) {
      const { sidebar, sidebarWidth, topBar } = state;
      const rightPanelOpen = hasRightPanel ? state.rightPanelOpen : savedPanelOpen;
      try {
        options.storage.set(storageKey, JSON.stringify({ version: storageVersion, sidebar, sidebarWidth, rightPanelOpen, topBar }));
      } catch {
        // The in-memory layout remains usable if storage is unavailable.
      }
    }
    const snapshot = state;
    for (const listener of [...listeners]) {
      if (state !== snapshot) break;
      if (listeners.has(listener)) listener(snapshot);
    }
    return true;
  }

  function resizeSidebar(width: number): void {
    if (Number.isFinite(width)) apply({ sidebarWidth: clampWidth(width) }, true);
  }

  function setSidebarMode(sidebar: SidebarMode): void {
    if (!isSidebarMode(sidebar)) return;
    apply({ sidebar }, true);
  }

  function setSidebarOverlayOpen(open: boolean): void {
    apply({ sidebarOverlayOpen: state.narrow && open });
  }

  const onMediaChange = () => {
    const narrow = media?.matches ?? false;
    if (narrow !== state.narrow) apply({ narrow, sidebarOverlayOpen: false });
  };
  let stopMedia: (() => void) | undefined;
  if (media?.addEventListener && media.removeEventListener) {
    media.addEventListener('change', onMediaChange);
    stopMedia = () => media.removeEventListener?.('change', onMediaChange);
  } else if (media?.addListener && media.removeListener) {
    media.addListener(onMediaChange);
    stopMedia = () => media.removeListener?.(onMediaChange);
  }

  return {
    get state() { return state; },
    sidebarWidthBounds,
    subscribe(listener) {
      if (destroyed) return () => {};
      const subscription = (next: ShellLayoutState) => listener(next);
      listeners.add(subscription);
      try {
        listener(state);
      } catch (error) {
        listeners.delete(subscription);
        throw error;
      }
      return () => { listeners.delete(subscription); };
    },
    setSidebarMode,
    toggleSidebar() {
      if (state.narrow) setSidebarOverlayOpen(!state.sidebarOverlayOpen);
      else setSidebarMode(state.sidebar === 'open' ? 'collapsed' : 'open');
    },
    resizeSidebar,
    resizeSidebarByKey(key, shiftKey = false, direction = 'ltr') {
      if (destroyed || (key !== 'ArrowLeft' && key !== 'ArrowRight')) return false;
      const step = shiftKey ? 64 : 16;
      const grows = direction === 'rtl' ? key === 'ArrowLeft' : key === 'ArrowRight';
      resizeSidebar(state.sidebarWidth + (grows ? step : -step));
      return true;
    },
    setSidebarOverlayOpen,
    setRightPanelOpen(open) {
      if (hasRightPanel) apply({ rightPanelOpen: open }, true);
    },
    setTopBarMode(topBar) {
      if (isTopBarMode(topBar)) apply({ topBar }, true);
    },
    onNavigate() {
      setSidebarOverlayOpen(false);
    },
    onEscape() {
      return state.sidebarOverlayOpen && apply({ sidebarOverlayOpen: false });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listeners.clear();
      stopMedia?.();
    },
  };
}
