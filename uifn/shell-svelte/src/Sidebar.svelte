<script lang="ts" module>
  import type { Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';

  export interface SidebarProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
    /** Accessible name of the `navigation` landmark. */
    label?: string;
    /** Shown above the items, such as a workspace switcher. */
    header?: Snippet;
    /** Shown below the items. */
    footer?: Snippet;
    /** Shows the resize handle while the desktop sidebar is open. */
    resizable?: boolean;
    resizeLabel?: string;
    /** Accessible name of the button that closes the sidebar overlay on narrow screens. */
    closeLabel?: string;
    children: Snippet;
  }
</script>

<script lang="ts">
  import { getShellContext } from './context.js';
  import OverlayClose from './OverlayClose.svelte';

  let {
    label = 'Primary',
    header,
    footer,
    resizable = true,
    resizeLabel = 'Resize sidebar',
    closeLabel = 'Close sidebar',
    children,
    class: className,
    ...rest
  }: SidebarProps = $props();

  type ThemeDirection = 'ltr' | 'rtl';

  const shell = getShellContext();
  $effect(() => shell.registerSidebar());
  const current = $derived(shell.state);
  // On narrow screens the shell's overlay state decides, so the sidebar, the scrim and the inert content appear together.
  const hidden = $derived(current.narrow ? !shell.sidebarOverlayOpen : current.sidebar === 'hidden');
  const showHandle = $derived(resizable && !current.narrow && current.sidebar === 'open');
  let drag: { pointerId: number; startX: number; startWidth: number; direction: ThemeDirection } | undefined = $state();

  // The handle can disappear mid-drag (narrower viewport, collapsed by a shortcut); end the drag with it.
  $effect(() => {
    if (!showHandle) drag = undefined;
  });

  function direction(element: Element): ThemeDirection {
    return getComputedStyle(element).direction === 'rtl' ? 'rtl' : 'ltr';
  }

  function handleKeydown(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
    // Leave modified arrows to the browser and the platform, such as Alt+Left for Back.
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const { min, max } = shell.layout.sidebarWidthBounds;
    let handled = false;
    if (event.key === 'Home' || event.key === 'End') {
      shell.layout.resizeSidebar(event.key === 'Home' ? min : max);
      handled = true;
    } else {
      handled = shell.layout.resizeSidebarByKey(event.key, event.shiftKey, direction(event.currentTarget));
    }
    if (handled) event.preventDefault();
  }

  function handlePointerDown(event: PointerEvent & { currentTarget: HTMLElement }): void {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: current.sidebarWidth,
      direction: direction(event.currentTarget),
    };
  }

  function handlePointerMove(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const delta = event.clientX - drag.startX;
    shell.layout.resizeSidebar(drag.startWidth + (drag.direction === 'rtl' ? -delta : delta));
  }

  function endDrag(event: PointerEvent & { currentTarget: HTMLElement }): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (event.type !== 'lostpointercapture' && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drag = undefined;
  }
</script>

<div
  {...rest}
  id={shell.sidebarId}
  class={className}
  data-uifn-shell-part="sidebar"
  data-state={current.narrow ? (shell.sidebarOverlayOpen ? 'overlay' : 'closed') : current.sidebar}
  data-resizing={drag ? '' : undefined}
  {hidden}
>
  <nav aria-label={label} tabindex="-1" data-uifn-shell-part="sidebar-nav">
    {#if current.narrow && shell.sidebarOverlayOpen}
      <OverlayClose label={closeLabel} onclose={() => shell.layout.onEscape()} />
    {/if}
    {#if header}
      <div data-uifn-shell-part="sidebar-header">{@render header()}</div>
    {/if}
    <div data-uifn-shell-part="sidebar-content">{@render children()}</div>
    {#if footer}
      <div data-uifn-shell-part="sidebar-footer">{@render footer()}</div>
    {/if}
  </nav>
  {#if showHandle}
    <!-- A focusable separator is an interactive window splitter in ARIA. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <div
      role="separator"
      tabindex="0"
      aria-label={resizeLabel}
      aria-orientation="vertical"
      aria-controls={shell.sidebarId}
      aria-valuenow={current.sidebarWidth}
      aria-valuemin={shell.layout.sidebarWidthBounds.min}
      aria-valuemax={shell.layout.sidebarWidthBounds.max}
      data-uifn-shell-part="resize-handle"
      onkeydown={handleKeydown}
      onpointerdown={handlePointerDown}
      onpointermove={handlePointerMove}
      onpointerup={endDrag}
      onpointercancel={endDrag}
      onlostpointercapture={endDrag}
    ></div>
  {/if}
</div>
