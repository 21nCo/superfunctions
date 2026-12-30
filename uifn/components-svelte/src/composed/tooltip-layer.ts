import type { TooltipRootProps } from '@uifn/svelte/tooltip';

export interface LayerTip {
  anchor: Element;
  text: string;
  keys: string | null;
  side: TooltipRootProps['side'];
}

const documents = new WeakSet<Document>();
const description = 'aria-describedby';
const tipAttribute = 'data-uifn-tip';
const crossingTime = 120;

function anchorOf(target: EventTarget | null): Element | null {
  return target instanceof Element ? target.closest('[' + tipAttribute + ']') : null;
}

function readTip(anchor: Element): LayerTip | null {
  const text = anchor.getAttribute(tipAttribute);
  if (!text?.trim() || anchor.getRootNode() !== document || anchor.closest('[hidden], [inert], [aria-hidden="true"]')) return null;
  if (typeof anchor.checkVisibility === 'function') {
    if (!anchor.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })) return null;
  } else {
    for (let node: Element | null = anchor; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return null;
    }
  }
  const side = anchor.getAttribute('data-uifn-tip-side');
  return {
    anchor, text, keys: anchor.getAttribute('data-uifn-tip-keys'),
    side: side === 'top' || side === 'right' || side === 'bottom' || side === 'left' ? side : undefined,
  };
}

/** Keep the app's latest description, including the distinction between an empty attribute and no attribute. */
export function describeAnchor(anchor: Element, id: string): () => void {
  let original: string | null = null;
  let applied: string | undefined;
  function withoutTip(value: string | null) {
    const tokens = value?.split(/\s+/);
    return tokens?.includes(id) ? tokens.filter((token) => token && token !== id).join(' ') || null : value;
  }
  function sync() {
    const value = anchor.getAttribute(description);
    if (value === applied) return;
    original = withoutTip(value);
    applied = original ? original + ' ' + id : id;
    if (value !== applied) anchor.setAttribute(description, applied);
  }
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(anchor, { attributeFilter: [description] });
  return () => {
    observer.disconnect();
    const value = anchor.getAttribute(description);
    // The app can render once more in the same task that dismisses the tooltip.
    if (value !== applied) original = withoutTip(value);
    if (value === original) return;
    if (original === null) anchor.removeAttribute(description);
    else anchor.setAttribute(description, original);
  };
}

interface LayerOptions {
  readonly openDelay: number;
  readonly skipDelay: number;
  readonly bubble: Element | null | undefined;
  render(tip: LayerTip | null): void;
}

export function mountTooltipLayer(options: LayerOptions) {
  if (documents.has(document)) return;
  documents.add(document);
  const listeners = new window.AbortController();
  const capture = { capture: true, signal: listeners.signal };
  let anchor: Element | null = null;
  let focused: Element | null = null;
  let hovered: Element | null = null;
  let shown: LayerTip | null = null;
  let skipUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pointerFocus = false;

  function close(leftAt = Date.now()) {
    clearTimeout(timer);
    observer.disconnect();
    if (shown) skipUntil = leftAt + options.skipDelay;
    shown = null;
    anchor = null;
    hovered = null;
    focused = null;
    options.render(null);
  }

  // Only watch the active path. Rebuild it if the app moves the anchor to a different parent.
  const observer = new MutationObserver(refresh);
  function refresh() {
    if (!anchor) return;
    const tip = readTip(anchor);
    if (!tip) return close();
    if (!shown || shown.anchor !== anchor || tip.text !== shown.text || tip.keys !== shown.keys || tip.side !== shown.side) {
      shown = tip;
      options.render(tip);
    }
    observer.disconnect();
    for (let node: Element | null = anchor; node; node = node.parentElement) {
      observer.observe(node, {
        childList: true,
        attributeFilter: ['style', 'class', 'hidden', 'inert', 'aria-hidden', tipAttribute, 'data-uifn-tip-keys', 'data-uifn-tip-side'],
      });
    }
  }

  function enter(next: Element, instant: boolean) {
    clearTimeout(timer);
    if (anchor === next && shown) return;
    anchor = next;
    const delay = instant || shown || Date.now() < skipUntil ? 0 : options.openDelay;
    if (delay > 0) timer = setTimeout(refresh, delay);
    else refresh();
  }

  function inBubble(target: EventTarget | null) {
    return target instanceof Node && options.bubble?.contains(target);
  }

  document.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return;
    if (inBubble(event.target)) {
      clearTimeout(timer);
      hovered = anchor;
      return;
    }
    const next = anchorOf(event.target);
    if (!next || next === hovered || next === anchorOf(event.relatedTarget)) return;
    hovered = next;
    enter(next, false);
  }, capture);

  document.addEventListener('pointerout', (event) => {
    if (event.pointerType === 'touch' || !hovered) return;
    if (inBubble(event.relatedTarget) || anchorOf(event.relatedTarget) === hovered) return;
    const leaving = hovered;
    hovered = null;
    if (anchor !== leaving || anchor === focused) return;
    if (!shown) return close();
    // Allow the pointer to cross the small space between the trigger and the bubble.
    const leftAt = Date.now();
    timer = setTimeout(() => close(leftAt), crossingTime);
  }, capture);

  document.addEventListener('pointerdown', (event) => {
    pointerFocus = true;
    if (event.pointerType === 'touch') close();
  }, capture);
  document.addEventListener('keydown', (event) => {
    pointerFocus = false;
    // Once open, the overlay stack handles Escape in order with dialogs and other popups.
    if (!shown && anchor && event.key === 'Escape' && !event.isComposing) close();
  }, capture);
  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (pointerFocus || !(target instanceof Element) || !target.matches(':focus-visible')) return;
    focused = anchorOf(target);
    if (focused) enter(focused, true);
  }, capture);
  document.addEventListener('focusout', () => {
    if (anchor && anchor === focused && anchor !== hovered) close();
    focused = null;
  }, capture);

  return {
    close,
    destroy() {
      listeners.abort();
      close();
      documents.delete(document);
    },
  };
}
