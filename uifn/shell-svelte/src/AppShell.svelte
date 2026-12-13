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
  import { focusUIFnElement, getUIFnTabbable } from '@uifn/dom';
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
  let localPanelOpen = $state(false);
  let root: HTMLDivElement | undefined = $state();
  let main: HTMLElement | undefined = $state();
  let returnFocus: HTMLElement | undefined;

  const hasSidebar = $derived(Boolean(sidebar));
  const hasPanel = $derived(Boolean(panel));
  // Without a sidebar there is nothing to open over the content, whatever the layout says.
  const sidebarOverlayOpen = $derived(hasSidebar && current.sidebarOverlayOpen);
  const panelColumnOpen = $derived(layout.hasRightPanel ? current.rightPanelOpen : localPanelOpen);
  // The rendered sidebar overlay always wins over the sheet, in the same update that shows it.
  const panelOpen = $derived(hasPanel && (current.narrow ? sheetOpen && !sidebarOverlayOpen : panelColumnOpen));
  const sheetShown = $derived(current.narrow && panelOpen);
  const overlayShown = $derived(sidebarOverlayOpen || sheetShown);

  $effect(() => {
    const unsubscribe = layout.subscribe((next) => untrack(() => {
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

  // The sidebar overlay can also appear without a layout change, when a sidebar is added while the layout has it open.
  $effect(() => {
    if (sidebarOverlayOpen) untrack(() => { sheetOpen = false; });
  });

  /** Finds one of the shell's own parts, in a document, a shadow root or a detached tree alike. */
  function byId(elementId: string): HTMLElement | null {
    return root?.querySelector<HTMLElement>(`[id="${elementId}"]`) ?? null;
  }

  /** The focused element of the shell's document or shadow root, followed into nested shadow roots. */
  function activeElement(): HTMLElement | null {
    const node = root?.getRootNode();
    let active = node && 'activeElement' in node ? (node.activeElement as HTMLElement | null) : null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as HTMLElement;
    return active;
  }

  /** Walks up from a node across shadow roots, so focus inside a component in the shell still counts as inside. */
  function composedAncestors(node: Node | null | undefined): Node[] {
    const result: Node[] = [];
    for (let current = node; current; current = current.parentNode ?? (current as ShadowRoot).host ?? null) result.push(current);
    return result;
  }

  function within(container: Node | null | undefined, node: Node | null | undefined): boolean {
    return Boolean(container && node && composedAncestors(node).includes(container));
  }

  function inHiddenPart(node: Node | null | undefined): boolean {
    return composedAncestors(node).some((ancestor) => ancestor instanceof HTMLElement && ancestor.hidden);
  }

  function unreachable(node: Node | null | undefined): boolean {
    return composedAncestors(node).some((ancestor) => ancestor instanceof HTMLElement && (ancestor.hidden || ancestor.inert));
  }

  /** What takes focus when an overlay opens: the sidebar's navigation, or the panel itself. */
  function overlayFocusTarget(target: string): HTMLElement | null {
    const container = byId(target);
    return target === sidebarId ? container?.querySelector<HTMLElement>('nav') ?? container : container;
  }

  function lostFocus(active: HTMLElement | null): boolean {
    return !active || !active.isConnected || active === root?.ownerDocument.body;
  }

  function layoutless(): boolean {
    return (root?.ownerDocument.documentElement.getClientRects().length ?? 0) === 0;
  }

  function focusOr(target: HTMLElement | undefined, fallback: HTMLElement | undefined): void {
    if (target && !unreachable(target) && focusUIFnElement(target) && activeElement() === target) return;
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
        const lost = lostFocus(active) || (closed?.hidden === true && within(closed, active));
        if (lost) restoreFocus();
        else returnFocus = undefined;
        return;
      }
      if (!target) return;
      const container = byId(target);
      if (!returnFocus && active && !lostFocus(active) && !within(container, active)) returnFocus = active;
      overlayFocusTarget(target)?.focus({ preventScroll: true });
    });
  });

  // A breakpoint or the layout can hide or remove a part that holds focus, such as the desktop panel or the resize
  // handle when the screen narrows. Once any overlay focus return has run, focus that was in the shell and is now
  // hidden or gone moves to main.
  let focusBefore: HTMLElement | null = null;
  $effect.pre(() => {
    void current;
    void panelOpen;
    untrack(() => {
      const active = activeElement();
      focusBefore = active && within(root, active) ? active : null;
    });
  });
  $effect(() => {
    void current;
    void panelOpen;
    const before = untrack(() => focusBefore);
    queueMicrotask(() => {
      const active = activeElement();
      const hidden = active && within(root, active) && inHiddenPart(active);
      const removed = before && !before.isConnected && lostFocus(active);
      if (hidden || removed) main?.focus({ preventScroll: true });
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
    if (sidebarOverlayOpen) return layout.onEscape();
    if (sheetShown) {
      sheetOpen = false;
      return true;
    }
    return false;
  }

  /** Keeps Tab inside the open overlay, so focus can't leave it for the page around the shell. */
  function trapTab(event: KeyboardEvent): void {
    const container = overlayTarget ? byId(overlayTarget) : null;
    if (!container) return;
    // Only the tab stops that are rendered count, so one hidden by CSS can't end the cycle early. A frame is one
    // stop: keys pressed inside its document don't reach the shell, as with any dialog in the parent page.
    const items = getUIFnTabbable(container, { displayCheck: layoutless() ? 'none' : 'full', includeIframes: false })
      .filter((element) => !unreachable(element));
    event.preventDefault();
    const index = items.indexOf(activeElement() as HTMLElement);
    const next = index === -1
      ? items[event.shiftKey ? items.length - 1 : 0]
      : items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length];
    // Tab may scroll the overlay so the new stop is in view, as native Tab does.
    if (next) next.focus();
    else overlayFocusTarget(overlayTarget!)?.focus({ preventScroll: true });
  }

  // Content inside an open overlay can replace or remove the focused control. Focus would fall to the page, out of
  // reach of the shell's Escape and Tab handling, so it goes back to the overlay.
  function recoverOverlayFocus(): void {
    queueMicrotask(() => {
      if (overlayTarget && lostFocus(activeElement())) overlayFocusTarget(overlayTarget)?.focus({ preventScroll: true });
    });
  }

  function handleFocusOut(event: FocusEvent): void {
    if (overlayShown && !event.relatedTarget) recoverOverlayFocus();
  }

  $effect(() => {
    const target = overlayTarget;
    const container = target ? untrack(() => byId(target)) : null;
    if (!container || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(recoverOverlayFocus);
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  });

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
        if (layout.hasRightPanel) layout.setRightPanelOpen(!current.rightPanelOpen);
        else localPanelOpen = !localPanelOpen;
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
  onfocusout={handleFocusOut}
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
