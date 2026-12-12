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
  import { deferMatchMedia } from './deferred-media.js';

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

  // The layout is fixed for the shell's lifetime, like the controller it wraps. A layout the shell creates starts
  // listening to the viewport only in the effect that also tears it down.
  const media = untrack(() => providedLayout ? undefined : deferMatchMedia(options?.matchMedia ?? globalThis.matchMedia?.bind(globalThis)));
  const layout = untrack(() => providedLayout ?? createShellLayout({
    ...options,
    matchMedia: media?.matchMedia,
    rightPanel: options?.rightPanel ?? (panel ? {} : undefined),
  }));
  const ownsLayout = media !== undefined;
  const id = $props.id();
  const sidebarId = `${id}-sidebar`;
  const panelId = `${id}-panel`;
  const mainId = `${id}-main`;

  let current = $state.raw(layout.state);
  let sheetOpen = $state(false);
  // Panel state for a supplied layout created without `rightPanel`, which ignores setRightPanelOpen.
  let fallbackPanelOpen: boolean | undefined = $state();
  let panelChanged = false;
  let root: HTMLDivElement | undefined = $state();
  let main: HTMLElement | undefined = $state();
  let returnFocus: HTMLElement | undefined;

  const hasSidebar = $derived(Boolean(sidebar));
  const hasPanel = $derived(Boolean(panel));
  // Without a sidebar there is nothing to open over the content, whatever the layout says.
  const sidebarOverlayOpen = $derived(hasSidebar && current.sidebarOverlayOpen);
  const panelColumnOpen = $derived(fallbackPanelOpen ?? current.rightPanelOpen);
  const panelOpen = $derived(hasPanel && (current.narrow ? sheetOpen : panelColumnOpen));
  const sheetShown = $derived(current.narrow && panelOpen);
  const overlayShown = $derived(sidebarOverlayOpen || sheetShown);

  $effect(() => {
    const unsubscribe = layout.subscribe((next) => untrack(() => {
      if (next.rightPanelOpen !== current.rightPanelOpen) {
        panelChanged = true;
        fallbackPanelOpen = undefined;
      }
      // One overlay at a time: the sidebar overlay, however it was opened, replaces the panel sheet.
      if (!next.narrow || (next.sidebarOverlayOpen && hasSidebar)) sheetOpen = false;
      current = next;
    }));
    media?.connect();
    return () => {
      unsubscribe();
      if (ownsLayout) layout.destroy();
    };
  });

  /** Looks up the shell's own elements in its document or shadow root. */
  function scope(): Document | ShadowRoot | undefined {
    return root?.getRootNode() as Document | ShadowRoot | undefined;
  }

  function byId(elementId: string): HTMLElement | null {
    return scope()?.getElementById(elementId) ?? null;
  }

  function activeElement(): HTMLElement | null {
    return (scope()?.activeElement as HTMLElement | null | undefined) ?? null;
  }

  function focusOr(target: HTMLElement | undefined, fallback: HTMLElement | undefined): void {
    if (target?.isConnected && !target.matches(':disabled') && !target.closest('[hidden], [inert]')) {
      target.focus({ preventScroll: true });
      if (activeElement() === target) return;
    }
    fallback?.focus({ preventScroll: true });
  }

  // Moves focus into an overlay when it opens, and back to what opened it when it closes,
  // however it was opened or closed (toggle, Escape, scrim, navigation, a wider viewport or the layout itself).
  const overlayTarget = $derived(sidebarOverlayOpen ? sidebarId : sheetShown ? panelId : undefined);
  let shownOverlay: string | undefined;
  $effect(() => {
    const target = overlayTarget;
    untrack(() => {
      const previous = shownOverlay;
      shownOverlay = target;
      if (!root || previous === target) return;
      const active = activeElement();
      if (previous && !target) {
        const closed = byId(previous);
        const lost = !active || !active.isConnected || active === root.ownerDocument.body || (closed?.hidden === true && closed.contains(active));
        if (lost) restoreFocus();
        else returnFocus = undefined;
        return;
      }
      if (!target) return;
      const container = byId(target);
      if (!returnFocus && active && active !== root.ownerDocument.body && !container?.contains(active)) returnFocus = active;
      const focusTarget = target === sidebarId ? container?.querySelector<HTMLElement>('nav') ?? container : container;
      focusTarget?.focus({ preventScroll: true });
    });
  });

  // A breakpoint or the layout can hide a pane that holds focus, such as the desktop panel when the screen narrows.
  // Once any overlay focus return has run, focus left in a hidden part of the shell moves to main.
  $effect(() => {
    void current;
    void panelOpen;
    queueMicrotask(() => {
      const active = activeElement();
      if (active && root?.contains(active) && active.closest('[hidden]')) main?.focus({ preventScroll: true });
    });
  });

  function rememberTrigger(trigger: HTMLElement | undefined): void {
    if (overlayShown) return;
    returnFocus = trigger ?? activeElement() ?? undefined;
  }

  function restoreFocus(): void {
    const target = returnFocus;
    returnFocus = undefined;
    queueMicrotask(() => focusOr(target, main));
  }

  function closeOverlays(): boolean {
    if (layout.onEscape()) return true;
    if (sheetShown) {
      sheetOpen = false;
      return true;
    }
    return false;
  }

  const tabbable = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

  /** Keeps Tab inside the open overlay, so focus can't leave it for the page around the shell. */
  function trapTab(event: KeyboardEvent): void {
    const container = overlayTarget ? byId(overlayTarget) : null;
    if (!container) return;
    const items = Array.from(container.querySelectorAll<HTMLElement>(tabbable))
      .filter((element) => !element.closest('[hidden], [inert]'));
    const active = activeElement();
    const first = items[0];
    const last = items[items.length - 1];
    if (!first || !last) {
      event.preventDefault();
      if (!container.contains(active)) container.focus({ preventScroll: true });
      return;
    }
    const inside = active ? container.contains(active) : false;
    if (event.shiftKey && (!inside || active === first || active === container || active?.tagName === 'NAV')) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (!inside || active === last)) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleKeydown(event: KeyboardEvent & { currentTarget: EventTarget & HTMLDivElement }): void {
    userKeydown?.(event);
    if (event.defaultPrevented || !overlayShown) return;
    if (event.key === 'Tab') trapTab(event);
    else if (event.key === 'Escape' && closeOverlays()) event.preventDefault();
  }

  function skipToMain(event: MouseEvent): void {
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
    get hasSidebar() { return hasSidebar; },
    sidebarId,
    panelId,
    mainId,
    toggleSidebar(trigger) {
      if (!hasSidebar) return;
      if (current.narrow && !current.sidebarOverlayOpen) rememberTrigger(trigger);
      layout.toggleSidebar();
    },
    togglePanel(trigger) {
      if (!hasPanel) return;
      if (!current.narrow) {
        const next = !panelColumnOpen;
        panelChanged = false;
        layout.setRightPanelOpen(next);
        // A supplied layout without `rightPanel` never reports a panel change; the shell then tracks it itself.
        if (!panelChanged) fallbackPanelOpen = next;
        return;
      }
      if (!sheetOpen) {
        rememberTrigger(trigger);
        layout.setSidebarOverlayOpen(false);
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
  data-sidebar-overlay={sidebarOverlayOpen ? 'open' : undefined}
  data-panel={hasPanel ? (panelOpen ? 'open' : 'closed') : undefined}
  data-topbar={current.topBar}
  style:--uifn-shell-sidebar-width={`${current.sidebarWidth}px`}
  onkeydown={handleKeydown}
>
  <a href={`#${mainId}`} data-uifn-shell-part="skip-link" inert={overlayShown} onclick={skipToMain}>{skipLinkLabel}</a>
  {#if sidebar}
    <div data-uifn-shell-part="sidebar-slot" inert={sheetShown}>{@render sidebar()}</div>
  {/if}
  <div data-uifn-shell-part="frame">
    {#if topbar}
      <div data-uifn-shell-part="topbar-slot" inert={overlayShown}>{@render topbar()}</div>
    {/if}
    <div data-uifn-shell-part="body">
      <main bind:this={main} id={mainId} tabindex="-1" aria-label={mainLabel} data-uifn-shell-part="main" inert={overlayShown}>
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
          inert={sidebarOverlayOpen}
        >
          {@render panel()}
        </aside>
      {/if}
    </div>
  </div>
  {#if overlayShown}
    <div data-uifn-shell-part="scrim" aria-hidden="true" onclick={closeOverlays}></div>
  {/if}
</div>
