import type { MenuState } from '@uifn/core';
import { createUIFnPositioner, type UIFnPositioner } from './positioning';
import type { UIFnDomScope } from './scope';
import { findUIFnItemScrollport, revealUIFnItemInScrollport } from './scrollport';

/** Marks content that the stylesheet caps to the viewport without restyling its rows. */
const VIEWPORT_ATTRIBUTE = 'data-uifn-context-menu-viewport';
/** The keys that move the highlight and that browsers also use to scroll. */
const MOVE_KEYS = /^(?:Home|End|ArrowUp|ArrowDown)$/;
const FLYOUT_STYLES = ['position', 'left', 'top', 'right', 'bottom'] as const;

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

export interface UIFnContextMenuViewportOptions {
  readonly content: HTMLElement;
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
 * absolutely positioned flyout is placed in viewport coordinates so the scrollport cannot clip it.
 */
export function createUIFnContextMenuViewport(
  scope: UIFnDomScope,
  options: UIFnContextMenuViewportOptions,
): UIFnContextMenuViewport {
  const { content, getState } = options;
  const flyouts = new Map<HTMLElement, { readonly positioner: UIFnPositioner; restore(): void }>();
  let handoff = handoffs.get(content) ?? null;
  handoffs.delete(content);
  let active = false;
  let revealOnFit = false;
  /** The row a keyboard move highlighted, until it is revealed. */
  let keyboardItem: string | null = null;
  let cancelFrame: () => void = () => undefined;

  /** The outermost out-of-flow element that holds `node` inside the content, if any. */
  const flyoutOf = (node: HTMLElement | null): HTMLElement | null => {
    let flyout: HTMLElement | null = null;
    for (let current = node; current && current !== content; current = current.parentElement) {
      if (/absolute|fixed/.test(scope.window.getComputedStyle(current).position)) flyout = current;
    }
    return flyout;
  };

  const reveal = () => {
    keyboardItem = null;
    const { open, activeItem } = getState();
    const item = open && activeItem ? options.getItemElement(activeItem) : null;
    if (!item || !content.contains(item)) return;
    const scrollport = findUIFnItemScrollport(scope, item, flyoutOf(item) ?? content);
    if (scrollport) revealUIFnItemInScrollport(scope, scrollport, item);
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
    if (!reference || !floating || (!flyouts.has(floating) && scope.window.getComputedStyle(floating).position === 'fixed')) return;
    let flyout = flyouts.get(floating);
    if (!flyout) {
      const previous = FLYOUT_STYLES.map((property) => [property, floating.style[property]] as const);
      const positioner = createUIFnPositioner(scope, {
        reference: () => {
          const path = getState().submenuPath;
          const owner = path.find((entry) => flyoutOf(options.getSubmenuContentElement(entry)) === floating);
          return owner === undefined ? reference : options.getItemElement(owner) ?? reference;
        },
        floating,
        placement: state.dir === 'rtl' ? 'left-start' : 'right-start',
        strategy: 'fixed',
        boundary: [],
        autoUpdate: true,
        collisionPadding: 8,
      });
      flyout = {
        positioner,
        restore() {
          positioner.destroy();
          for (const [property, value] of previous) floating.style[property] = value;
        },
      };
      flyouts.set(floating, flyout);
      // The application's logical insets would otherwise stretch or collapse the fixed box.
      Object.assign(floating.style, { right: 'auto', bottom: 'auto' });
    }
    flyout.positioner.start();
  };

  const release = () => {
    active = false;
    content.removeAttribute(VIEWPORT_ATTRIBUTE);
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
      const scrolls = height > availableHeight
        && [...content.querySelectorAll<HTMLElement>('[role="menu"]')]
          .every((menu) => canUIFnFlyoutLeave(scope, flyoutOf(menu), content));
      if (scrolls && !active) {
        active = true;
        content.setAttribute(VIEWPORT_ATTRIBUTE, '');
        if (handoff) content.scrollTop = handoff.scrollTop;
        placeFlyout();
      } else if (!scrolls && active) release();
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
