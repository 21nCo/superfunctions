import type { UIFnDomScope } from './scope';

/**
 * Scrolls `scrollport` just enough to show all of `item` inside its padding box, like
 * `scrollIntoView({ block: 'nearest' })` but without scrolling the page or any other ancestor.
 * Does nothing when the scrollport does not overflow.
 */
export function revealUIFnItemInScrollport(scope: UIFnDomScope, scrollport: HTMLElement, item: HTMLElement): void {
  if (scrollport.scrollHeight <= scrollport.clientHeight) return;
  const box = item.getBoundingClientRect();
  const padding = scope.window.getComputedStyle(scrollport);
  const innerTop = scrollport.getBoundingClientRect().top + scrollport.clientTop;
  const top = innerTop + Number.parseFloat(padding.paddingTop);
  const bottom = innerTop + scrollport.clientHeight - Number.parseFloat(padding.paddingBottom);
  scrollport.scrollTop += box.top < top ? box.top - top : Math.max(0, box.bottom - bottom);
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
