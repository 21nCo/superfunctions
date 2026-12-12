<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import type { ShellLayout, ShellLayoutOptions } from '@uifn/shell';

  export interface AppShellProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
    /** A layout from `createShellLayout`. Without one the shell creates its own from `options` and destroys it on unmount. */
    layout?: ShellLayout;
    /** Options for the layout the shell creates when `layout` is not given. */
    options?: ShellLayoutOptions;
    /** Usually a `<Sidebar>`. */
    sidebar?: Snippet;
    /** Usually a `<TopBar>`. */
    topbar?: Snippet;
    /** Content of the side panel, an `aside` landmark named by `panelLabel`. */
    panel?: Snippet;
    panelLabel?: string;
    /** Accessible name of the `main` landmark. */
    mainLabel?: string;
    skipLinkLabel?: string;
    children: Snippet;
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { createShellLayout } from '@uifn/shell';
  import { setShellContext } from './context.js';

  let {
    layout: providedLayout,
    options,
    sidebar,
    topbar,
    panel,
    panelLabel = 'Details',
    mainLabel,
    skipLinkLabel = 'Skip to main content',
    children,
    class: className,
    onkeydown: userKeydown,
    ...rest
  }: AppShellProps = $props();

  // The layout is fixed for the shell's lifetime, like the controller it wraps.
  const layout = untrack(() => providedLayout ?? createShellLayout({
    ...options,
    rightPanel: options?.rightPanel ?? (panel ? {} : undefined),
  }));
  const ownsLayout = untrack(() => providedLayout === undefined);
  const id = $props.id();
  const sidebarId = `${id}-sidebar`;
  const panelId = `${id}-panel`;
  const mainId = `${id}-main`;

  let current = $state.raw(layout.state);
  let sheetOpen = $state(false);
  let root: HTMLDivElement | undefined = $state();
  let returnFocus: HTMLElement | undefined;

  const hasPanel = $derived(Boolean(panel));
  const panelOpen = $derived(hasPanel && (current.narrow ? sheetOpen : current.rightPanelOpen));
  const sheetShown = $derived(current.narrow && panelOpen);
  const overlayShown = $derived(current.sidebarOverlayOpen || sheetShown);

  $effect(() => {
    const unsubscribe = layout.subscribe((next) => {
      if (!next.narrow) sheetOpen = false;
      current = next;
    });
    return () => {
      unsubscribe();
      if (ownsLayout) layout.destroy();
    };
  });

  // Move focus into an overlay when it opens, so Escape and Tab start there.
  const overlayTarget = $derived(current.sidebarOverlayOpen ? sidebarId : sheetShown ? panelId : undefined);
  $effect(() => {
    const target = overlayTarget;
    if (!target) return;
    const container = untrack(() => root)?.ownerDocument.getElementById(target);
    const focusTarget = target === sidebarId ? container?.querySelector<HTMLElement>('nav') ?? container : container;
    focusTarget?.focus({ preventScroll: true });
  });

  function rememberTrigger(trigger: HTMLElement | undefined): void {
    returnFocus = trigger ?? (root?.ownerDocument.activeElement as HTMLElement | null) ?? undefined;
  }

  function restoreFocus(): void {
    const target = returnFocus;
    returnFocus = undefined;
    if (target?.isConnected) queueMicrotask(() => target.focus({ preventScroll: true }));
  }

  function closeOverlays(): boolean {
    if (layout.onEscape()) return true;
    if (sheetShown) {
      sheetOpen = false;
      return true;
    }
    return false;
  }

  function handleKeydown(event: KeyboardEvent & { currentTarget: EventTarget & HTMLDivElement }): void {
    userKeydown?.(event);
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    if (closeOverlays()) {
      event.preventDefault();
      restoreFocus();
    }
  }

  function dismiss(): void {
    if (closeOverlays()) restoreFocus();
  }

  function skipToMain(event: MouseEvent): void {
    const main = root?.ownerDocument.getElementById(mainId);
    if (!main) return;
    event.preventDefault();
    main.focus();
  }

  setShellContext({
    layout,
    get state() { return current; },
    get collapsed() { return !current.narrow && current.sidebar === 'collapsed'; },
    get panelOpen() { return panelOpen; },
    get hasPanel() { return hasPanel; },
    sidebarId,
    panelId,
    mainId,
    toggleSidebar(trigger) {
      if (current.narrow && !current.sidebarOverlayOpen) {
        sheetOpen = false;
        rememberTrigger(trigger);
      }
      layout.toggleSidebar();
    },
    togglePanel(trigger) {
      if (!current.narrow) {
        layout.setRightPanelOpen(!current.rightPanelOpen);
        return;
      }
      if (!sheetOpen) {
        layout.setSidebarOverlayOpen(false);
        rememberTrigger(trigger);
      }
      sheetOpen = !sheetOpen;
    },
    navigated() {
      layout.onNavigate();
    },
  });
</script>

<div
  {...rest}
  bind:this={root}
  class={className}
  data-uifn-shell="root"
  data-sidebar={current.sidebar}
  data-narrow={current.narrow ? '' : undefined}
  data-sidebar-overlay={current.sidebarOverlayOpen ? 'open' : undefined}
  data-panel={hasPanel ? (panelOpen ? 'open' : 'closed') : undefined}
  data-topbar={current.topBar}
  style:--uifn-shell-sidebar-width={`${current.sidebarWidth}px`}
  onkeydown={handleKeydown}
>
  <a href={`#${mainId}`} data-uifn-shell-part="skip-link" onclick={skipToMain}>{skipLinkLabel}</a>
  {#if sidebar}
    <div data-uifn-shell-part="sidebar-slot" inert={sheetShown}>{@render sidebar()}</div>
  {/if}
  <div data-uifn-shell-part="frame">
    {#if topbar}
      <div data-uifn-shell-part="topbar-slot" inert={overlayShown}>{@render topbar()}</div>
    {/if}
    <div data-uifn-shell-part="body">
      <main id={mainId} tabindex="-1" aria-label={mainLabel} data-uifn-shell-part="main" inert={overlayShown}>
        {@render children()}
      </main>
      {#if panel}
        <aside
          id={panelId}
          aria-label={panelLabel}
          tabindex="-1"
          data-uifn-shell-part="panel"
          data-sheet={sheetShown ? '' : undefined}
          hidden={!panelOpen}
          inert={current.sidebarOverlayOpen}
        >
          {@render panel()}
        </aside>
      {/if}
    </div>
  </div>
  {#if overlayShown}
    <div data-uifn-shell-part="scrim" aria-hidden="true" onclick={dismiss}></div>
  {/if}
</div>
