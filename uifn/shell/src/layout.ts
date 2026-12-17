import { clampRangeValue } from '@uifn/core/algorithms';
import type { AppearanceProfileStorage, PreferenceMediaQueryList, ThemeDirection, ThemePreferenceEnvironment } from '@uifn/theme';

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
  /** The layout was created with the `rightPanel` option, so `setRightPanelOpen` applies. */
  readonly hasRightPanel: boolean;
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

function subscribeToViewport(media: PreferenceMediaQueryList | undefined, listener: () => void): () => void {
  let notify: (() => void) | undefined = listener;
  const onChange = () => notify?.();
  let remove: (() => void) | undefined;
  const hasLegacyListenerPair = media?.addListener && media.removeListener;
  if (media?.addEventListener && (media.removeEventListener || !hasLegacyListenerPair)) {
    media.addEventListener('change', onChange);
    remove = () => media.removeEventListener?.('change', onChange);
  } else if (media?.addListener) {
    media.addListener(onChange);
    remove = () => media.removeListener?.(onChange);
  }
  return () => {
    notify = undefined;
    remove?.();
  };
}

type ShellPreferences = Pick<ShellLayoutState, 'sidebar' | 'sidebarWidth' | 'rightPanelOpen' | 'topBar'>;

function readStoredLayout(storage: AppearanceProfileStorage, key: string): Partial<ShellPreferences> | undefined {
  let raw: string | null | undefined;
  try {
    raw = storage.get(key);
  } catch {
    return undefined;
  }
  if (raw === undefined) return undefined;
  if (raw === null) return {};

  try {
    const parsed = JSON.parse(raw);
    // A newer client may still be using this key. Preserve its record.
    if (Number.isInteger(parsed?.version) && parsed.version > storageVersion) return undefined;
    if (parsed?.version !== storageVersion) return {};
    return {
      sidebar: isSidebarMode(parsed.sidebar) ? parsed.sidebar : undefined,
      sidebarWidth: positivePixels(parsed.sidebarWidth),
      rightPanelOpen: typeof parsed.rightPanelOpen === 'boolean' ? parsed.rightPanelOpen : undefined,
      topBar: isTopBarMode(parsed.topBar) ? parsed.topBar : undefined,
    };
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
  const requestedBreakpoint = options.narrow;
  const narrowBreakpoint = typeof requestedBreakpoint === 'number'
    && Number.isFinite(requestedBreakpoint) && requestedBreakpoint >= 1
    ? requestedBreakpoint
    : 768;
  const matchMedia = options.matchMedia ?? globalThis.matchMedia?.bind(globalThis);
  const media = matchMedia?.(`(width < ${narrowBreakpoint}px)`);
  const storage = options.storage;
  const storageKey = options.storageKey ?? SHELL_LAYOUT_STORAGE_KEY;
  const stored = (storage ? readStoredLayout(storage, storageKey) : undefined) ?? {};
  const hasRightPanel = options.rightPanel !== undefined;
  const defaultPanelOpen = options.rightPanel?.open === true;
  const listeners = new Set<(state: ShellLayoutState) => void>();

  let destroyed = false;
  let pendingPreferences: Partial<ShellPreferences> = {};
  let state: ShellLayoutState = Object.freeze({
    sidebar: stored.sidebar ?? defaultSidebar,
    sidebarWidth: clampWidth(stored.sidebarWidth ?? defaultWidth),
    rightPanelOpen: hasRightPanel && (stored.rightPanelOpen ?? defaultPanelOpen),
    topBar: stored.topBar ?? defaultTopBar,
    narrow: media?.matches ?? false,
    sidebarOverlayOpen: false,
  });

  function persistPreferences(changed: Partial<ShellPreferences>): void {
    if (!storage) return;
    pendingPreferences = { ...pendingPreferences, ...changed };
    const current = readStoredLayout(storage, storageKey);
    if (current === undefined) return;

    try {
      const record = { version: storageVersion, ...current, ...pendingPreferences };
      const result: unknown = storage.set(storageKey, JSON.stringify(record));
      if (result !== false) pendingPreferences = {};
    } catch {
      // Retain changes in memory until a later write can read and update the record.
    }
  }

  function apply(change: Partial<ShellLayoutState>, preferences?: Partial<ShellPreferences>): boolean {
    if (destroyed || Object.entries(change).every(([key, value]) => state[key as keyof ShellLayoutState] === value)) {
      return false;
    }

    state = Object.freeze({ ...state, ...change });
    if (preferences) persistPreferences(preferences);
    const snapshot = state;
    const errors: unknown[] = [];
    for (const listener of [...listeners]) {
      if (state !== snapshot) break;
      if (!listeners.has(listener)) continue;
      try {
        listener(snapshot);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'UIfn shell layout subscribers failed');
    return true;
  }

  function updatePreferences(change: Partial<ShellPreferences>): void {
    const changed = apply(change, change);
    if (!changed && !destroyed && Object.keys(pendingPreferences).length > 0) persistPreferences({});
  }

  function resizeSidebar(width: number): void {
    if (Number.isFinite(width)) updatePreferences({ sidebarWidth: clampWidth(width) });
  }

  function setSidebarMode(sidebar: SidebarMode): void {
    if (!isSidebarMode(sidebar)) return;
    updatePreferences({ sidebar });
  }

  function setSidebarOverlayOpen(open: boolean): void {
    apply({ sidebarOverlayOpen: state.narrow && open });
  }

  const stopMedia = subscribeToViewport(media, () => {
    const narrow = media?.matches ?? false;
    if (narrow !== state.narrow) apply({ narrow, sidebarOverlayOpen: false });
  });

  return {
    get state() { return state; },
    sidebarWidthBounds,
    hasRightPanel,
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
      if (hasRightPanel) updatePreferences({ rightPanelOpen: open });
    },
    setTopBarMode(topBar) {
      if (isTopBarMode(topBar)) updatePreferences({ topBar });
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
      stopMedia();
    },
  };
}
