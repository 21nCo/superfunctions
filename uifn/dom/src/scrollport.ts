import type { UIFnDomScope } from './scope';

/**
 * How much larger a transform draws an element than its layout size, for one axis. Layout sizes are
 * whole pixels, so a difference below one pixel is rounding and not a scale.
 */
export function getUIFnRenderedScale(rendered: number, layout: number): number {
  return rendered > 0 && layout > 0 && Math.abs(rendered - layout) >= 1 ? rendered / layout : 1;
}

/**
 * Scrolls `scrollport` just enough to show all of `item` inside its padding box, like
 * `scrollIntoView({ block: 'nearest' })` but without scrolling the page or any other ancestor.
 * Does nothing when the scrollport does not overflow.
 */
export function revealUIFnItemInScrollport(scope: UIFnDomScope, scrollport: HTMLElement, item: HTMLElement): void {
  if (scrollport.scrollHeight <= scrollport.clientHeight) return;
  const box = item.getBoundingClientRect();
  const outer = scrollport.getBoundingClientRect();
  const padding = scope.window.getComputedStyle(scrollport);
  // Rectangles include transforms; client sizes, padding and scrollTop do not.
  const scale = getUIFnRenderedScale(outer.height, scrollport.offsetHeight);
  const innerTop = outer.top + scrollport.clientTop * scale;
  const top = innerTop + Number.parseFloat(padding.paddingTop) * scale;
  const bottom = innerTop + (scrollport.clientHeight - Number.parseFloat(padding.paddingBottom)) * scale;
  scrollport.scrollTop += (box.top < top ? box.top - top : Math.max(0, box.bottom - bottom)) / scale;
}

/** The nearest element from `item`'s parent up to `boundary` (inclusive) that scrolls vertically. */
export function findUIFnItemScrollport(scope: UIFnDomScope, item: HTMLElement, boundary: HTMLElement): HTMLElement | null {
  for (let node = item.parentElement; node; node = node.parentElement) {
    const overflow = scope.window.getComputedStyle(node).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight) return node;
    if (node === boundary) return null;
  }
  return null;
}
