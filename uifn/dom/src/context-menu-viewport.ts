import type { MenuState } from '@uifn/core';
import { createUIFnPositioner, type UIFnPositioner, type UIFnVirtualAnchor } from './positioning';
import type { UIFnDomScope } from './scope';
import { findUIFnItemScrollport, getUIFnRenderedScale, revealUIFnItemInScrollport } from './scrollport';

/** Marks content that the stylesheet caps to the viewport without restyling its rows. */
const VIEWPORT_ATTRIBUTE = 'data-uifn-context-menu-viewport';
/** Marks a flyout shown as a popover, so the stylesheet can drop the browser's popover box styles. */
const FLYOUT_ATTRIBUTE = 'data-uifn-context-menu-flyout';
/** The keys that move the highlight and that browsers also use to scroll. */
const MOVE_KEYS = /^(?:Home|End|ArrowUp|ArrowDown)$/;
const FLYOUT_STYLES = ['position', 'left', 'top', 'right', 'bottom'] as const;
/** The sizes an application can give a flyout relative to the menu. */
const FLYOUT_SIZES = [
  'width', 'minWidth', 'maxWidth', 'height', 'minHeight', 'maxHeight',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
] as const;
/** How much larger a transform draws the menu than its layout height, for the stylesheet's cap. */
const SCALE_VARIABLE = '--uifn-context-menu-viewport-scale';
const VIEWPORT_PADDING = 8;

/**
 * Whether a fixed `floating` can leave the scrollport `boundary`: it cannot when an element from its
 * parent up to `boundary` is its containing block (transform, filter, contain and the like).
 */
export function canUIFnFlyoutLeave(scope: UIFnDomScope, floating: HTMLElement | null, boundary: HTMLElement): boolean {
  for (let node = floating?.parentElement; node && boundary.contains(node); node = node.parentElement) {
    const style = scope.window.getComputedStyle(node) as CSSStyleDeclaration & Record<string, string | undefined>;
    if (
      ['transform', 'translate', 'scale', 'rotate', 'perspective', 'filter', 'backdropFilter']
        .some((property) => (style[property] || 'none') !== 'none')
      || /paint|layout|strict|content/.test(style.contain ?? '')
      || /transform|translate|scale|rotate|perspective|filter/.test(style.willChange ?? '')
      || (style.containerType || 'normal') !== 'normal'
    ) return false;
  }
  return true;
}

/**
 * The percentage sizes of an absolutely positioned `flyout` in pixels, resolved against the element
 * that contains it now.
 */
function resolveRelativeSizes(scope: UIFnDomScope, flyout: HTMLElement) {
  const probe = scope.document.createElement('div');
  // Used sizes are pixels; only an element without a box reports the percentage it inherits.
  probe.style.display = 'none';
  for (const property of FLYOUT_SIZES) probe.style[property] = 'inherit';
  flyout.append(probe);
  const inherited = scope.window.getComputedStyle(probe);
  const relative = FLYOUT_SIZES
    .map((property) => [property, inherited[property]] as const)
    .filter(([, value]) => value.includes('%'));
  probe.remove();
  if (relative.length === 0) return [];
  // A sibling has the same containing block.
  const { position } = scope.window.getComputedStyle(flyout);
  probe.style.cssText = `position: ${position}; visibility: hidden; box-sizing: content-box; min-width: 0; max-width: none; min-height: 0; max-height: none; padding: 0; border: 0`;
  flyout.after(probe);
  const sizes = relative.map(([property, value]) => {
    // Padding percentages refer to the width on every side.
    const axis = /height/i.test(property) ? 'height' : 'width';
    probe.style[axis] = value;
    return [property, scope.window.getComputedStyle(probe)[axis]] as const;
  });
  probe.remove();
  return sizes;
}

export interface UIFnContextMenuViewportOptions {
  readonly content: HTMLElement;
  /** The element the binding positions: the content itself or an element around it. */
  readonly getPositioner: () => HTMLElement | null;
  readonly getState: () => MenuState;
  readonly getItemElement: (id: string) => HTMLElement | null;
  readonly getSubmenuContentElement: (id: string) => HTMLElement | null;
}

export interface UIFnContextMenuViewport {
  /** Call when the menu opens: the active row is revealed once the menu has been measured. */
  open(): void;
  /** Call after the root is positioned, with the height the viewport leaves for it. */
  fit(availableHeight: number | undefined): void;
  /** Call on every state change; `keyboard` marks a move whose row must be revealed. */
  sync(keyboard: boolean): void;
  destroy(): void;
}

interface Handoff { readonly scrollTop: number; readonly reveal: boolean }

// A framework rebuilds the binding when a row or its ref changes. The next binding for the same
// content continues from the scroll position the previous one left.
const handoffs = new WeakMap<HTMLElement, Handoff>();

/**
 * Scrolls context menu content whose markup the application owns, only while it is taller than
 * the viewport. Until then the application's layout is untouched. While it scrolls, the open
 * absolutely positioned flyout is placed in viewport coordinates so the scrollport cannot clip it,
 * and in the browser's top layer when an element in between (a transformed list) would still trap it.
 */
export function createUIFnContextMenuViewport(
  scope: UIFnDomScope,
  options: UIFnContextMenuViewportOptions,
): UIFnContextMenuViewport {
  const { content, getState } = options;
  const flyouts = new Map<HTMLElement, { readonly positioner: UIFnPositioner; raise(): void; restore(): void }>();
  let handoff = handoffs.get(content) ?? null;
  handoffs.delete(content);
  let active = false;
  let revealOnFit = false;
  let scale = 1;
  /** The row a keyboard move highlighted, until it is revealed. */
  let keyboardItem: string | null = null;
  let cancelFrame: () => void = () => undefined;

  /** The outermost out-of-flow element that holds `node` inside the content, if any. */
  const flyoutOf = (node: HTMLElement | null): HTMLElement | null => {
    if (!node || !content.contains(node)) return null;
    let flyout: HTMLElement | null = null;
    for (let current: HTMLElement | null = node; current && current !== content; current = current.parentElement) {
      if (/absolute|fixed/.test(scope.window.getComputedStyle(current).position)) flyout = current;
    }
    return flyout;
  };

  /** Whether fixed coordinates alone take the flyout out of the scrollport; a popover is not trapped at all. */
  const canLeave = (floating: HTMLElement | null) => (
    floating?.hasAttribute('popover') || canUIFnFlyoutLeave(scope, floating, content)
  );
  const canPlaceFlyouts = () => typeof content.showPopover === 'function'
    || [...content.querySelectorAll<HTMLElement>('[role="menu"]')].every((menu) => canLeave(flyoutOf(menu)));

  const isScrollport = () => /auto|scroll/.test(scope.window.getComputedStyle(content).overflowY)
    && content.scrollHeight > content.clientHeight;

  /** Marks the content and reports whether that made it a scrollport; an application's own overflow or height can win. */
  const cap = () => {
    const height = content.offsetHeight;
    content.setAttribute(VIEWPORT_ATTRIBUTE, '');
    if (isScrollport() && content.offsetHeight < height) return true;
    content.removeAttribute(VIEWPORT_ATTRIBUTE);
    return false;
  };

  const reveal = () => {
    keyboardItem = null;
    // A menu that is not capped here scrolls, if at all, in a scrollport the application owns.
    if (!active) return;
    const { open, activeItem } = getState();
    const item = open && activeItem ? options.getItemElement(activeItem) : null;
    if (!item || !content.contains(item)) return;
    const scrollport = findUIFnItemScrollport(scope, item, flyoutOf(item) ?? content);
    if (scrollport) revealUIFnItemInScrollport(scope, scrollport, item);
  };

  /** The menu's side edges at the row's vertical position, so that a flyout opens beside the menu. */
  const besideMenu = (item: HTMLElement): UIFnVirtualAnchor => ({
    contextElement: item,
    getBoundingClientRect() {
      const row = item.getBoundingClientRect();
      const menu = content.getBoundingClientRect();
      return new DOMRect(menu.left, row.top, menu.width, row.height);
    },
  });

  /** The positioner works with layout sizes: moves a menu that a transform draws larger back into the viewport. */
  const keepInViewport = () => {
    const positioner = options.getPositioner();
    if (!positioner) return;
    const box = content.getBoundingClientRect();
    const { clientWidth, clientHeight } = scope.document.documentElement;
    for (const [side, start, drawn, layout, room] of [
      ['left', box.left, box.width, content.offsetWidth, clientWidth],
      ['top', box.top, box.height, content.offsetHeight, clientHeight],
    ] as const) {
      if (getUIFnRenderedScale(drawn, layout) <= 1) continue;
      const target = Math.max(VIEWPORT_PADDING, Math.min(start, room - VIEWPORT_PADDING - drawn));
      positioner.style[side] = `${Number.parseFloat(positioner.style[side]) + target - start}px`;
    }
  };

  const placeFlyout = () => {
    const state = getState();
    const id = active && state.open
      ? state.submenuPath.find((entry) => flyoutOf(options.getSubmenuContentElement(entry)))
      : undefined;
    const reference = id === undefined ? null : options.getItemElement(id);
    const floating = id === undefined ? null : flyoutOf(options.getSubmenuContentElement(id));
    flyouts.forEach((flyout, element) => { if (element !== floating) flyout.positioner.stop(); });
    // A flyout the application already fixes to the viewport keeps its own position.
    if (!reference || !floating || (!flyouts.has(floating) && canLeave(floating) && scope.window.getComputedStyle(floating).position === 'fixed')) return;
    let flyout = flyouts.get(floating);
    if (!flyout) {
      // Fixed positioning would resolve the application's percentages against the window.
      const sizes = resolveRelativeSizes(scope, floating);
      const previous = [...FLYOUT_STYLES, ...sizes.map(([property]) => property)]
        .map((property) => [property, floating.style[property]] as const);
      const positioner = createUIFnPositioner(scope, {
        reference: () => {
          const path = getState().submenuPath;
          const owner = path.find((entry) => flyoutOf(options.getSubmenuContentElement(entry)) === floating);
          return besideMenu((owner === undefined ? null : options.getItemElement(owner)) ?? reference);
        },
        floating,
        placement: state.dir === 'rtl' ? 'left-start' : 'right-start',
        strategy: 'fixed',
        boundary: [],
        autoUpdate: true,
        collisionPadding: VIEWPORT_PADDING,
      });
      let raised = false;
      flyout = {
        positioner,
        raise() {
          if (!raised) {
            if (canLeave(floating)) return;
            raised = true;
            floating.setAttribute(FLYOUT_ATTRIBUTE, '');
            floating.setAttribute('popover', 'manual');
          }
          // Moving the menu in the document closes its popovers.
          if (floating.isConnected && !floating.matches(':popover-open')) floating.showPopover();
        },
        restore() {
          positioner.destroy();
          if (raised) {
            floating.removeAttribute('popover');
            floating.removeAttribute(FLYOUT_ATTRIBUTE);
          }
          for (const [property, value] of previous) floating.style[property] = value;
        },
      };
      flyouts.set(floating, flyout);
      // The application's logical insets would otherwise stretch or collapse the fixed box.
      Object.assign(floating.style, { right: 'auto', bottom: 'auto' }, Object.fromEntries(sizes));
    }
    flyout.raise();
    flyout.positioner.start();
  };

  const release = () => {
    active = false;
    content.removeAttribute(VIEWPORT_ATTRIBUTE);
    scale = 1;
    content.style.removeProperty(SCALE_VARIABLE);
    flyouts.forEach((flyout) => flyout.restore());
    flyouts.clear();
  };

  // The framework commits the new row state before the next frame.
  const schedule = () => {
    cancelFrame();
    cancelFrame = scope.requestAnimationFrame(() => {
      placeFlyout();
      if (keyboardItem !== null) reveal();
    });
  };

  // Runs after the menu's own handler. A move that has nowhere to go leaves the state unchanged, and the
  // browser would then scroll the menu away from the highlighted row, or the page behind it.
  const releaseKeyDown = scope.on('keydown', (raw) => {
    const event = raw as KeyboardEvent;
    const target = event.target as HTMLElement;
    if (!active || event.defaultPrevented || !MOVE_KEYS.test(event.key) || !content.contains(target)) return;
    if (target.isContentEditable || target.matches('input, textarea, select')) return;
    event.preventDefault();
    keyboardItem = getState().activeItem;
    schedule();
  });

  return {
    open() { revealOnFit = handoff === null; },
    fit(availableHeight) {
      // Without a box (still hidden) or viewport geometry there is nothing to measure.
      if (!availableHeight || content.offsetHeight === 0) return;
      const height = active
        ? content.scrollHeight + content.offsetHeight - content.clientHeight
        : content.offsetHeight;
      const measured = Math.max(1, getUIFnRenderedScale(content.getBoundingClientRect().height, content.offsetHeight));
      // Layout heights are whole pixels: following every small difference would resize the menu without end.
      if (Math.abs(measured - scale) > 0.01) {
        scale = measured;
        content.style.setProperty(SCALE_VARIABLE, String(scale));
      }
      const scrolls = height * scale > availableHeight && canPlaceFlyouts() && (active ? isScrollport() : cap());
      if (scrolls) keepInViewport();
      if (scrolls && !active) {
        active = true;
        if (handoff) content.scrollTop = handoff.scrollTop;
        placeFlyout();
      } else if (!scrolls) release();
      if (revealOnFit || handoff?.reveal) reveal();
      revealOnFit = false;
      handoff = null;
    },
    sync(keyboard) {
      const { activeItem } = getState();
      // Focusing the row reports the same row again; a pointer move reports another one.
      if (keyboard) keyboardItem = activeItem;
      else if (keyboardItem !== activeItem) keyboardItem = null;
      schedule();
    },
    destroy() {
      cancelFrame();
      releaseKeyDown();
      if (getState().open) {
        handoffs.set(content, {
          scrollTop: handoff?.scrollTop ?? content.scrollTop,
          reveal: keyboardItem !== null || handoff?.reveal === true,
        });
      }
      release();
    },
  };
}
