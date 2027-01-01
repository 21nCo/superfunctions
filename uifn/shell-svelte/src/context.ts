import { getContext, setContext } from 'svelte';
import type { ShellLayout, ShellLayoutState } from '@uifn/shell';

export interface ShellContext {
  readonly layout: ShellLayout;
  readonly state: ShellLayoutState;
  /** The desktop sidebar is the collapsed icon rail. */
  readonly collapsed: boolean;
  /** The side panel is shown: as a column on wide screens, as a sheet on narrow ones. */
  readonly panelOpen: boolean;
  readonly hasPanel: boolean;
  /** The shell was given a `sidebar`. */
  readonly hasSidebar: boolean;
  /** A `<Sidebar>` is mounted in the shell; without one there is no narrow-screen overlay. */
  readonly sidebarMounted: boolean;
  /** The narrow-screen sidebar overlay is shown: the layout has it open and a `<Sidebar>` is mounted. */
  readonly sidebarOverlayOpen: boolean;
  readonly sidebarId: string;
  readonly panelId: string;
  readonly mainId: string;
  /** Toggles the sidebar: the overlay on narrow screens, the icon rail on wide ones. */
  toggleSidebar(trigger?: HTMLElement): void;
  /** Toggles the side panel. On narrow screens the sheet does not change the saved preference. */
  togglePanel(trigger?: HTMLElement): void;
  /** Closes the narrow-screen sidebar overlay after navigation. */
  navigated(): void;
  /** Called by `<Sidebar>` while it is mounted: the narrow-screen overlay opens only over a rendered `<Sidebar>`. */
  registerSidebar(): () => void;
}

const key = Symbol('uifn-shell');

export function setShellContext(context: ShellContext): void {
  setContext(key, context);
}

export function getOptionalShellContext(): ShellContext | undefined {
  return getContext<ShellContext | undefined>(key);
}

/** The enclosing AppShell's layout and state. Throws outside an AppShell. */
export function getShellContext(): ShellContext {
  const context = getOptionalShellContext();
  if (!context) throw new Error('UIfn shell parts must be rendered inside <AppShell>.');
  return context;
}
