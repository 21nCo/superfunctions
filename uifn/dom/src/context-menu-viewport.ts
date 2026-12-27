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
const STRETCH_AXES = [['width', 'left', 'right'], ['height', 'top', 'bottom']] as const;
const STRETCH_STYLES = [
  'boxSizing', 'top', 'right', 'bottom', 'left',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderTopStyle', 'borderRightStyle', 'borderBottomStyle', 'borderLeftStyle',
] as const;
/** How much larger a transform draws the menu than its layout height, for the stylesheet's cap. */
const SCALE_VARIABLE = '--uifn-context-menu-viewport-scale';
const BLOCK_INSETS_VARIABLE = '--uifn-context-menu-viewport-block-insets';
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
 * Resolves percentages and auto sizes stretched by opposing insets in the original containing block.
 */
function resolveRelativeSizes(scope: UIFnDomScope, flyout: HTMLElement) {
  const probe = scope.document.createElement('div');
  // Used sizes are pixels; only an element without a box reports the percentage it inherits.
  probe.style.display = 'none';
  for (const property of [...FLYOUT_SIZES, ...STRETCH_STYLES]) probe.style[property] = 'inherit';
  flyout.append(probe);
  const inherited = scope.window.getComputedStyle(probe);
  const sizes = FLYOUT_SIZES.map((property) => [property, inherited[property]] as const);
  const stretch = STRETCH_AXES.filter(([axis, start, end]) =>
    inherited[axis] === 'auto' && inherited[start] && inherited[start] !== 'auto'
    && inherited[end] && inherited[end] !== 'auto');
  const stretchStyles = STRETCH_STYLES.map((property) => [property, inherited[property]] as const);
  probe.remove();

  // A sibling has the same containing block.
  const { position } = scope.window.getComputedStyle(flyout);
  probe.style.cssText = `position: ${position}; visibility: hidden; box-sizing: content-box; min-width: 0; max-width: none; min-height: 0; max-height: none; padding: 0; border: 0`;
  flyout.after(probe);
  const containingBlock = probe.offsetParent;
  const resolved = sizes.filter(([, value]) => value.includes('%')).map(([property, value]) => {
    // Padding percentages refer to the width on every side.
    const axis = /height/i.test(property) ? 'height' : 'width';
    probe.style[axis] = value;
    return [property, scope.window.getComputedStyle(probe)[axis]] as const;
  });
  if (stretch.length) {
    Object.assign(probe.style, Object.fromEntries(sizes), Object.fromEntries(stretchStyles));
    for (const [axis] of stretch) resolved.push([axis, scope.window.getComputedStyle(probe)[axis]]);
  }
  probe.remove();
  return { resolved, containingBlock };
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
 * Caps and scrolls context menu content whose markup the application owns, only while it is taller than
 * the viewport. Until then the application's layout is untouched. While it is capped, the open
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

  const canScroll = () => /auto|scroll/.test(scope.window.getComputedStyle(content).overflowY);

  /**
   * Marks the content while that makes it lower than its natural height; an application's own overflow or
   * height can win. Rows that shrink to fit need the cap as much as rows that scroll.
   */
  const cap = (availableHeight: number) => {
    if (!active && content.offsetHeight * scale <= availableHeight) return false;
    const style = scope.window.getComputedStyle(content);
    // The available height budgets for the border box, even when max-block-size caps the content box.
    const blockInsets = style.boxSizing === 'content-box'
      ? [style.paddingBlockStart, style.paddingBlockEnd, style.borderBlockStartWidth, style.borderBlockEndWidth]
        .reduce((total, value) => total + (Number.parseFloat(value) || 0), 0)
      : 0;
    content.style.setProperty(BLOCK_INSETS_VARIABLE, `${blockInsets}px`);
    // Content that fills its cap is naturally no lower. Measuring it would interrupt a running scroll.
    if (active && canScroll() && content.offsetHeight * scale >= availableHeight - scale) return true;
    content.removeAttribute(VIEWPORT_ATTRIBUTE);
    const height = content.offsetHeight;
    if (height * scale <= availableHeight) return false;
    content.setAttribute(VIEWPORT_ATTRIBUTE, '');
    if (canScroll() && content.offsetHeight < height) return true;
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

  /** The rendered scrollport can extend past the viewport due to margins or transforms. */
  const keepInViewport = () => {
    const positioner = options.getPositioner();
    if (!positioner) return;
    const box = content.getBoundingClientRect();
    const { clientWidth, clientHeight } = scope.document.documentElement;
    for (const [side, start, drawn, room] of [
      ['left', box.left, box.width, clientWidth],
      ['top', box.top, box.height, clientHeight],
    ] as const) {
      if (start >= 0 && start + drawn <= room) continue;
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
    flyouts.forEach((flyout, element) => {
      if (element === floating) return;
      flyout.restore();
      flyouts.delete(element);
    });
    // A flyout the application already fixes to the viewport keeps its own position.
    if (!reference || !floating || (!flyouts.has(floating) && canLeave(floating) && scope.window.getComputedStyle(floating).position === 'fixed')) return;
    let flyout = flyouts.get(floating);
    if (!flyout) {
      const previous = FLYOUT_STYLES.map((property) => [property, floating.style[property]] as const);
      const previousSizes = new Map<(typeof FLYOUT_SIZES)[number], { readonly value: string; readonly written: string }>();
      let raised = false;
      const restoreSizes = () => {
        // A size the application changed in the meantime is the application's to keep.
        for (const [property, { value, written }] of previousSizes) {
          if (floating.style[property] === written) floating.style[property] = value;
        }
        previousSizes.clear();
      };
      const sizeToContainingBlock = () => {
        // Read the authored styles again so responsive rules are evaluated at the new size.
        const placed = FLYOUT_STYLES.map((property) => [property, floating.style[property]] as const);
        restoreSizes();
        for (const [property, value] of previous) floating.style[property] = value;
        let measured = floating;
        if (raised) {
          // The browser gives a popover insets of its own: measure a copy that has only the authored ones.
          measured = floating.cloneNode(false) as HTMLElement;
          measured.removeAttribute('popover');
          measured.removeAttribute(FLYOUT_ATTRIBUTE);
          floating.after(measured);
        }
        const { resolved, containingBlock } = resolveRelativeSizes(scope, measured);
        if (raised) measured.remove();
        for (const [property, value] of placed) floating.style[property] = value;
        for (const [property, value] of resolved) {
          const before = floating.style[property];
          floating.style[property] = value;
          previousSizes.set(property, { value: before, written: floating.style[property] });
        }
        return containingBlock;
      };
      const containingBlock = sizeToContainingBlock();
      // The application's logical insets would otherwise stretch or collapse the fixed box.
      Object.assign(floating.style, { right: 'auto', bottom: 'auto' });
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
      let cancelResize = (): void => undefined;
      const resize = () => {
        cancelResize();
        cancelResize = scope.requestAnimationFrame(() => {
          if (!positioner.running || !floating.isConnected) return;
          sizeToContainingBlock();
          void positioner.update().catch((error) => scope.environment.error(error));
        });
      };
      const stopResize = scope.observeResize(containingBlock ?? content, resize, true);
      scope.window.addEventListener('resize', resize);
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
          cancelResize();
          stopResize();
          scope.window.removeEventListener('resize', resize);
          positioner.destroy();
          if (raised) {
            floating.removeAttribute('popover');
            floating.removeAttribute(FLYOUT_ATTRIBUTE);
          }
          restoreSizes();
          for (const [property, value] of previous) floating.style[property] = value;
        },
      };
      flyouts.set(floating, flyout);
    }
    flyout.raise();
    flyout.positioner.start();
  };

  const release = () => {
    active = false;
    content.removeAttribute(VIEWPORT_ATTRIBUTE);
    scale = 1;
    content.style.removeProperty(SCALE_VARIABLE);
    content.style.removeProperty(BLOCK_INSETS_VARIABLE);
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
      const measured = Math.max(1, getUIFnRenderedScale(content.getBoundingClientRect().height, content.offsetHeight));
      // Layout heights are whole pixels: following every small difference would resize the menu without end.
      if (Math.abs(measured - scale) > 0.01) {
        scale = measured;
        content.style.setProperty(SCALE_VARIABLE, String(scale));
      }
      const capped = canPlaceFlyouts() && cap(availableHeight);
      if (capped) keepInViewport();
      if (capped && !active) {
        active = true;
        if (handoff) content.scrollTop = handoff.scrollTop;
        placeFlyout();
      } else if (!capped) release();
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
