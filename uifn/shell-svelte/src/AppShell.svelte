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
    /** Accessible name of the button that closes the panel sheet on narrow screens. */
    panelCloseLabel?: string;
    /** Accessible name of the `main` landmark. */
    mainLabel?: string;
    skipLinkLabel?: string;
    children: Snippet;
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import { focusUIFnElement, getUIFnTabbable, isUIFnFocusable } from '@uifn/dom';
  import { createShellLayout } from '@uifn/shell';
  import { setShellContext } from './context.js';
  import { deferMatchMedia } from './deferred-media.js';
  import OverlayClose from './OverlayClose.svelte';

  let {
    layout: providedLayout,
    options,
    sidebar,
    topbar,
    panel,
    panelLabel = 'Details',
    panelCloseLabel = 'Close details',
    mainLabel,
    skipLinkLabel = 'Skip to main content',
    children,
    class: className,
    onkeydown: userKeydown,
    onfocusout: userFocusOut,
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
  // How many `<Sidebar>` components are mounted in the shell. A custom sidebar snippet without one has no overlay.
  let sidebarsMounted = $state(0);
  let main: HTMLElement | undefined = $state();
  let returnFocus: HTMLElement | undefined;
  // The opener of a sidebar overlay whose <Sidebar> unmounted while the layout kept it open, as when one <Sidebar>
  // replaces another ({#key}, or {#if} between two). A replacement reopening the overlay takes it back.
  let suspendedReturn: HTMLElement | undefined;
  // Where the shell itself left focus while that opener was kept (the return after the overlay closed, or main when
  // focus was lost). The replacement takes the kept opener back only while focus is still exactly there: focus the app
  // moved, or that was already elsewhere, belongs to whatever brought the sidebar back.
  let gapFocus: HTMLElement | undefined;

  /**
   * Moves focus as the shell, recording the element while an opener is kept for a replacement <Sidebar>. The record is
   * set before the move, so a focus handler that brings a <Sidebar> back at once sees it, and kept afterwards only when
   * focus is on that element: a handler that sent focus elsewhere made that the app's choice.
   */
  function shellFocus(element: HTMLElement, move: () => boolean): boolean {
    const kept = suspendedReturn;
    if (kept) gapFocus = element;
    const moved = move();
    if (kept && suspendedReturn === kept) gapFocus = activeElement() === element ? element : undefined;
    return moved;
  }

  function focusMain(): void {
    const target = main;
    if (target) shellFocus(target, () => { target.focus({ preventScroll: true }); return activeElement() === target; });
  }

  function dropSuspended(): void {
    suspendedReturn = undefined;
    gapFocus = undefined;
  }
  // The instance token of an opener of this shell, such as a toggle, recorded when it is kept: the toggle renders its
  // button again when the sidebar goes away and comes back, and unmounting strips the old button's attributes.
  const openerTokens = new WeakMap<HTMLElement, string>();

  function keepOpener(opener: HTMLElement | undefined): HTMLElement | undefined {
    const token = opener?.dataset.uifnShellOpener;
    // Only this shell's own toggles; a nested shell's toggle has no stand-in here.
    if (opener && token && opener.closest('[data-uifn-shell="root"]') === root) openerTokens.set(opener, token);
    return opener;
  }

  const hasSidebar = $derived(Boolean(sidebar));
  const hasPanel = $derived(Boolean(panel));
  // Without a sidebar there is nothing to open over the content, whatever the layout says. Only `<Sidebar>` draws the
  // narrow-screen overlay and holds its focus target, so a custom sidebar snippet without it gets no overlay: no scrim,
  // nothing made inert and no focus move.
  const sidebarOverlayOpen = $derived(hasSidebar && sidebarsMounted > 0 && current.sidebarOverlayOpen);
  const panelColumnOpen = $derived(layout.hasRightPanel ? current.rightPanelOpen : localPanelOpen);
  // The rendered sidebar overlay always wins over the sheet, in the same update that shows it.
  const panelOpen = $derived(hasPanel && (current.narrow ? sheetOpen && !sidebarOverlayOpen : panelColumnOpen));
  const sheetShown = $derived(current.narrow && panelOpen);
  const overlayShown = $derived(sidebarOverlayOpen || sheetShown);

  $effect(() => {
    const unsubscribe = layout.subscribe((next) => untrack(() => {
      // One overlay at a time: the sidebar overlay, however it was opened, replaces the panel sheet.
      if (!next.narrow || (next.sidebarOverlayOpen && hasSidebar && sidebarsMounted > 0)) sheetOpen = false;
      if (!next.sidebarOverlayOpen) dropSuspended();
      current = next;
    }));
    media?.connect();
    return () => {
      unsubscribe();
      if (ownsLayout) layout.destroy();
    };
  });

  // The sidebar overlay can also appear without a layout change, when a sidebar is added while the layout has it open.
  // A removed panel closes its sheet, so passing a panel again doesn't reopen it without a user action.
  $effect(() => {
    if (sidebarOverlayOpen || !hasPanel) untrack(() => { sheetOpen = false; });
  });

  /** Finds one of the shell's own parts, in a document, a shadow root or a detached tree alike. */
  function byId(elementId: string): HTMLElement | null {
    return root?.querySelector<HTMLElement>(`[id="${elementId}"]`) ?? null;
  }

  /** The focused element of the shell's document or shadow root, followed into nested shadow roots. */
  function activeElement(): HTMLElement | null {
    const node = root?.getRootNode();
    let active = node && 'activeElement' in node ? (node.activeElement as HTMLElement | null) : null;
    // A shadow root reports nothing when focus is outside it, such as in a dialog portalled to the page.
    if (!active && root?.isConnected && node !== root.ownerDocument) active = root.ownerDocument.activeElement as HTMLElement | null;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement as HTMLElement;
    return active;
  }

  /**
   * Walks up from a node across shadow roots, so focus inside a component in the shell still counts as inside. A
   * slotted node goes through its slot, so the component's shadow wrappers around the slot count too.
   */
  function composedAncestors(node: Node | null | undefined): Node[] {
    const result: Node[] = [];
    for (let current = node; current; current = (current as Element).assignedSlot ?? current.parentNode ?? (current as ShadowRoot).host ?? null) {
      result.push(current);
    }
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

  /** A toggle that rendered its button again stands in for the old button: the same instance, found by its token. */
  function remounted(target: HTMLElement | undefined): HTMLElement | undefined {
    if (!target || target.isConnected || !root) return target;
    const token = openerTokens.get(target);
    if (!token) return target;
    const matches = [...root.querySelectorAll<HTMLElement>('[data-uifn-shell-opener]')].filter(
      (element) => element.dataset.uifnShellOpener === token && element.closest('[data-uifn-shell="root"]') === root,
    );
    return matches.length === 1 ? matches[0] : target;
  }

  function focusOrMain(candidate: HTMLElement | undefined): void {
    const target = remounted(candidate);
    if (target && !unreachable(target) && shellFocus(target, () => focusUIFnElement(target) && activeElement() === target)) return;
    focusMain();
  }

  // Moves focus into an overlay when it opens, and back to what opened it when it closes,
  // however it was opened or closed (toggle, Escape, scrim, navigation, a wider viewport or the layout itself).
  const overlayTarget = $derived(sidebarOverlayOpen ? sidebarId : sheetShown ? panelId : undefined);
  let shownOverlay: string | undefined;
  // A focus return still queued when the shell goes away goes to its opener, not to an overlay that is gone.
  $effect(() => () => {
    shownOverlay = undefined;
  });
  $effect(() => {
    const target = overlayTarget;
    untrack(() => {
      const previous = shownOverlay;
      shownOverlay = target;
      if (!root || previous === target) return;
      const suspended = suspendedReturn;
      const shellLeft = gapFocus;
      dropSuspended();
      const active = activeElement();
      if (previous && !target) {
        const closed = byId(previous);
        // Focus inside the overlay returns to its opener even when the part stays visible, as on a wider screen.
        const lost = lostFocus(active) || within(closed, active);
        if (previous === sidebarId && sidebarsMounted === 0 && current.sidebarOverlayOpen) {
          // The <Sidebar> went away under an open overlay. Keep the opener for a replacement that reopens it.
          suspendedReturn = returnFocus;
          if (lost) restoreFocus(closed);
          else returnFocus = undefined;
          return;
        }
        if (lost) restoreFocus(closed);
        else returnFocus = undefined;
        return;
      }
      if (!target) return;
      const container = byId(target);
      // Making the rest of the shell inert can blur the opener before this runs (a layout call from a shortcut rather
      // than a toggle), so the element focused before the update stands in for it.
      const opener = !lostFocus(active) ? active : focusBefore?.isConnected ? focusBefore : null;
      // A replacement <Sidebar> takes back the opener kept while it was gone when focus is lost or still where the shell
      // left it during the gap. Focus the app moved since, or a control that brought the sidebar back, is the opener.
      if (!returnFocus && target === sidebarId && suspended && (!opener || (shellLeft && opener === shellLeft))) returnFocus = suspended;
      if (!returnFocus && opener && !within(container, opener)) returnFocus = keepOpener(opener);
      overlayFocusTarget(target)?.focus({ preventScroll: true });
    });
  });

  // A breakpoint or the layout can hide or remove a part that holds focus, such as the desktop panel or the resize
  // handle when the screen narrows. Once any overlay focus return has run, focus that was in the shell and is now
  // hidden or gone moves to main.
  let focusBefore: HTMLElement | null = null;
  // Overlay focus returns queued and not yet run. The shell's own fallbacks to main wait for them, so a return can
  // tell focus the app moved from focus the shell moved.
  let pendingReturns = 0;
  $effect.pre(() => {
    void current;
    void panelOpen;
    void hasSidebar;
    // A <Sidebar> mounting can open the overlay over a layout that already has it open.
    void sidebarsMounted;
    untrack(() => {
      const active = activeElement();
      focusBefore = active && within(root, active) ? active : null;
    });
  });
  $effect(() => {
    void current;
    void panelOpen;
    void hasSidebar;
    const before = untrack(() => focusBefore);
    queueMicrotask(() => {
      const active = activeElement();
      const hidden = active && within(root, active) && inHiddenPart(active);
      const gone = before && (!before.isConnected || inHiddenPart(before)) && lostFocus(active);
      if ((hidden || gone) && pendingReturns === 0) focusMain();
    });
  });

  function rememberTrigger(trigger: HTMLElement | undefined): void {
    if (overlayShown) return;
    const active = activeElement();
    // Focus on the page itself is no opener, so a focus return still pending can carry its own forward.
    returnFocus = keepOpener(trigger ?? (lostFocus(active) ? undefined : active ?? undefined));
  }

  /** Returns focus that was lost or left in a closed overlay to its opener, once the update has settled. */
  function restoreFocus(closed: HTMLElement | null): void {
    const target = returnFocus;
    returnFocus = undefined;
    pendingReturns += 1;
    queueMicrotask(() => {
      pendingReturns -= 1;
      // An overlay that opened again in the meantime has taken focus; it returns focus here when it closes.
      if (shownOverlay) {
        returnFocus ??= target;
        return;
      }
      // A newer return queued behind this one, from a later close, is the one that applies.
      if (pendingReturns > 0) return;
      // Focus the app moved in the meantime, such as to main from a page mounted in the same update, stays there.
      const active = activeElement();
      if (!lostFocus(active) && !within(closed, active) && !unreachable(active)) return;
      focusOrMain(target);
    });
  }

  function closeOverlays(): boolean {
    if (sidebarOverlayOpen) return layout.onEscape();
    if (sheetShown) {
      sheetOpen = false;
      return true;
    }
    return false;
  }

  /** Frames without a tabindex attribute in the container, including those inside open shadow roots. */
  function implicitFrames(container: Element | ShadowRoot): HTMLIFrameElement[] {
    const frames: HTMLIFrameElement[] = [];
    for (const element of container.querySelectorAll('*')) {
      if (element.localName === 'iframe' && !element.hasAttribute('tabindex')) frames.push(element as HTMLIFrameElement);
      if (element.shadowRoot) frames.push(...implicitFrames(element.shadowRoot));
    }
    return frames;
  }

  /** Keeps Tab inside the open overlay, so focus can't leave it for the page around the shell. */
  function trapTab(event: KeyboardEvent): void {
    const container = overlayTarget ? byId(overlayTarget) : null;
    if (!container) return;
    // Only the tab stops that are rendered count, so one hidden by CSS can't end the cycle early. A frame is one
    // stop: keys pressed inside its document don't reach the shell, as with any dialog in the parent page.
    const display = layoutless() ? 'none' : 'full';
    // Frames without a tabindex attribute are tab stops in the browser too, but the tabbable collection only matches
    // elements with one. They are marked tabindex 0 for this synchronous collection only, so they are ordered like
    // every other stop: by shadow and slot scope, after positive tabindex in their scope, and skipped inside a host
    // with a negative tabindex. The shell's own observer ignores tabindex changes.
    const frames = implicitFrames(container);
    for (const frame of frames) frame.setAttribute('tabindex', '0');
    let items: HTMLElement[];
    try {
      items = getUIFnTabbable(container, { displayCheck: display, includeIframes: false });
    } finally {
      for (const frame of frames) frame.removeAttribute('tabindex');
    }
    // Checked again without the attribute, so a frame that CSS hides once it is restored is not a stop.
    const marked = new Set<Element>(frames);
    const stops = items.filter((element) => !unreachable(element)
      && (!marked.has(element) || isUIFnFocusable(element, { displayCheck: display })));
    event.preventDefault();
    const index = stops.indexOf(activeElement() as HTMLElement);
    const next = index === -1
      ? stops[event.shiftKey ? stops.length - 1 : 0]
      : stops[(index + (event.shiftKey ? -1 : 1) + stops.length) % stops.length];
    // Tab may scroll the overlay so the new stop is in view, as native Tab does.
    if (next) next.focus();
    else overlayFocusTarget(overlayTarget!)?.focus({ preventScroll: true });
  }

  // Content inside an open overlay can replace or remove the focused control. Focus would fall to the page, out of
  // reach of the shell's Escape and Tab handling, so it goes back to the overlay.
  function recoverOverlayFocus(): void {
    queueMicrotask(() => {
      if (!overlayTarget) return;
      const active = activeElement();
      const container = byId(overlayTarget);
      const stranded = lostFocus(active) || (within(container, active) && (unreachable(active) || active!.matches(':disabled')));
      if (stranded) overlayFocusTarget(overlayTarget)?.focus({ preventScroll: true });
    });
  }

  function handleFocusOut(event: FocusEvent & { currentTarget: EventTarget & HTMLDivElement }): void {
    userFocusOut?.(event);
    if (overlayShown && !event.relatedTarget) recoverOverlayFocus();
  }

  // Watches the whole shell, so a replaced overlay element or a control disabled, hidden or made inert in place counts.
  // Mutations inside a component's open shadow root aren't seen from the light DOM, so each shadow root that holds
  // focus in the shell is watched too, from the time focus enters it until the overlay closes.
  $effect(() => {
    const shell = root;
    if (!overlayTarget || !shell || typeof MutationObserver === 'undefined') return;
    const watched = new Set<ShadowRoot>();
    // A watched shadow root whose host has left the shell is dropped, so a replaced component isn't kept alive.
    const options: MutationObserverInit = { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'inert'] };
    const observer = new MutationObserver((records) => {
      let pruned = false;
      for (const node of watched) {
        if (within(shell, node.host)) continue;
        node.removeEventListener('focusin', watchFocus);
        watched.delete(node);
        pruned = true;
      }
      // An observer can't stop watching one node, so it starts over on the shell and the roots still in it; a root
      // moved elsewhere, such as into a portal, then no longer pulls focus back.
      if (pruned) {
        observer.disconnect();
        observer.observe(shell, options);
        for (const node of watched) observer.observe(node, options);
      }
      // Changes made only outside the shell, such as in a component that moved into a portal, leave focus alone.
      if (records.some((record) => within(shell, record.target))) recoverOverlayFocus();
    });
    observer.observe(shell, options);
    // Focus moving between shadow roots inside one host doesn't reach the shell (focus events stop where the target
    // and related target meet), so each watched shadow root listens for focus too.
    function watchFocus(): void {
      for (const node of composedAncestors(activeElement())) {
        if (!(node instanceof ShadowRoot) || watched.has(node) || !within(shell, node.host)) continue;
        watched.add(node);
        observer.observe(node, options);
        node.addEventListener('focusin', watchFocus);
      }
    }
    watchFocus();
    shell.addEventListener('focusin', watchFocus);
    return () => {
      shell.removeEventListener('focusin', watchFocus);
      for (const node of watched) node.removeEventListener('focusin', watchFocus);
      observer.disconnect();
    };
  });

  function handleKeydown(event: KeyboardEvent & { currentTarget: EventTarget & HTMLDivElement }): void {
    userKeydown?.(event);
    if (event.defaultPrevented || !overlayShown) return;
    // A modified Tab belongs to the browser or platform, as in Sidebar's resize handle.
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey) trapTab(event);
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
    get sidebarMounted() { return sidebarsMounted > 0; },
    get sidebarOverlayOpen() { return sidebarOverlayOpen; },
    sidebarId,
    panelId,
    mainId,
    toggleSidebar(trigger) {
      if (!hasSidebar) return;
      // On narrow screens only a mounted <Sidebar> has an overlay to open.
      if (current.narrow && sidebarsMounted === 0) return;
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
    registerSidebar() {
      // Called from an effect: reading the count there would make that effect depend on what it writes.
      untrack(() => { sidebarsMounted += 1; });
      return () => untrack(() => {
        // The last <Sidebar> going away removes the narrow-screen toggle in the same update, after this runs. Focus
        // on a part removed that way falls to the page, so it moves to main.
        // Focus in an open overlay is the overlay's to return or recover.
        const active = activeElement();
        const held = active && !shownOverlay && within(root, active) ? active : null;
        sidebarsMounted -= 1;
        if (held) queueMicrotask(() => {
          if (!held.isConnected && lostFocus(activeElement()) && pendingReturns === 0) focusMain();
        });
      });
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
          {#if sheetShown}
            <OverlayClose label={panelCloseLabel} onclose={closeOverlays} />
          {/if}
          {@render panel()}
        </aside>
      {/if}
    </div>
  </div>
  {#if overlayShown}
    <div data-uifn-shell-part="scrim" aria-hidden="true" onclick={closeOverlays}></div>
  {/if}
</div>
