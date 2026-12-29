import type { UIFnController } from '@uifn/core';
import { mountPopup } from './popup-ownership';
import type { UIFnDomPlatform } from './platform';
import { createUIFnPortal, type UIFnPortalEnvironment, type UIFnPortalHandle, type UIFnPortalTarget } from './portal';
import {
  createUIFnPositioner,
  type UIFnPlacement,
  type UIFnPositioner,
  type UIFnPositionStrategy,
} from './positioning';
import { findUIFnItemScrollport, revealUIFnItemInScrollport } from './scrollport';

type ResolveElement = HTMLElement | (() => HTMLElement | null) | null;
type PopupController = UIFnController<
  Record<string, unknown>,
  Record<string, unknown>,
  Record<string, unknown>,
  Record<string, unknown>
>;

export interface UIFnPopupDomBindingOptions {
  readonly platform: UIFnDomPlatform;
  readonly controller: PopupController;
  readonly id: string;
  readonly trigger: ResolveElement;
  readonly content: ResolveElement;
  readonly positioner?: ResolveElement;
  readonly reference?: ResolveElement;
  /** Interactive elements that belong to the popup but may sit outside its reference and content. */
  readonly insideElements?: () => readonly (HTMLElement | null)[];
  readonly placement?: UIFnPlacement;
  readonly strategy?: UIFnPositionStrategy;
  readonly sideOffset?: number;
  readonly collisionPadding?: number;
  readonly matchReferenceWidth?: boolean;
  readonly closeOnPointerOutside?: boolean;
  readonly closeOnFocusOutside?: boolean;
  readonly closeOnEscape?: boolean;
  readonly restoreFocus?: boolean;
  readonly portalNode?: Node | null;
  readonly portalTarget?: UIFnPortalTarget;
  /** The environment whose default container applies; the platform scope's when it sets none. */
  readonly portalEnvironment?: UIFnPortalEnvironment;
  readonly portalDisabled?: boolean;
  readonly portalManagedExternally?: boolean;
  /**
   * The element of the option the keyboard highlights while focus stays on the trigger or input
   * (`aria-activedescendant`). When given, the binding scrolls it into view inside the popup
   * after it opens and after each keyboard move.
   */
  readonly getHighlightedElement?: () => HTMLElement | null;
  readonly getOpen: (state: Record<string, unknown>) => boolean;
  readonly setOpen: (open: boolean) => void;
}

export interface UIFnPopupDomBinding {
  readonly open: boolean;
  readonly destroyed: boolean;
  update(): void;
  destroy(): void;
}

function resolve(value: ResolveElement | undefined): HTMLElement | null {
  return typeof value === 'function' ? value() : value ?? null;
}

/**
 * A measured width as a CSS length that keeps its value when a framework rewrites the `style` attribute.
 * Browsers write style text with about six significant digits, so 66.390625px comes back as 66.3906px, which lays
 * out 1/64px narrower and makes an open popup's resize observers report a loop. Two decimals survive that, and
 * rounding up by less than 1/64px never makes the popup narrower than its reference.
 */
function stableWidth(width: number): string {
  return `${Math.ceil(width * 100) / 100}px`;
}

/**
 * Owns the browser behavior shared by non-modal popup primitives such as
 * Select, Combobox, DatePicker, and ColorPicker.
 *
 * Core remains DOM-free: it publishes open state and events. Framework
 * adapters render parts and refs. This service owns portalling, collision-aware
 * positioning, outside/escape dismissal, and focus restoration.
 */
export function createUIFnPopupDomBinding(
  options: UIFnPopupDomBindingOptions,
): UIFnPopupDomBinding {
  const { platform, controller } = options;
  const { scope } = platform;
  scope.assertAlive('create popup DOM binding');
  let destroyed = false;
  let open = false;
  let releasePopup: () => void = () => undefined;
  let positioner: UIFnPositioner | null = null;
  let portal: UIFnPortalHandle | null = null;
  let cancelDeferredStart: () => void = () => undefined;
  let cancelReveal: () => void = () => undefined;
  let keyDown: Event | null = null;
  // A reveal owed once positioning settles (the popup's height is capped only then). A refresh can
  // replace the opening timer, so it carries the reveal too.
  let revealPending = false;
  const revealAfterPositioning = () => {
    if (!revealPending) return;
    revealPending = false;
    revealHighlighted();
  };

  const trigger = () => resolve(options.trigger);
  const reference = () => resolve(options.reference) ?? trigger();
  const content = () => resolve(options.content);
  const floating = () => resolve(options.positioner) ?? content();

  // Scroll the highlighted option into view inside the popup only (never the page) after the
  // framework has committed the state that moved it.
  const revealHighlighted = () => {
    // A positioning promise can settle after the binding or its scope is gone.
    if (!options.getHighlightedElement || destroyed || scope.destroyed) return;
    cancelReveal();
    cancelReveal = scope.requestAnimationFrame(() => {
      cancelReveal = () => undefined;
      if (destroyed || !options.getOpen(controller.getState())) return;
      const item = options.getHighlightedElement?.();
      const contentElement = content();
      if (!item || !contentElement?.contains(item)) return;
      // The scroll cap may sit on the content or on a positioner that wraps it; never search past them.
      const positionerElement = floating();
      const boundary = positionerElement?.contains(contentElement) ? positionerElement : contentElement;
      const scrollport = findUIFnItemScrollport(scope, item, boundary);
      if (scrollport) revealUIFnItemInScrollport(scope, scrollport, item);
    });
  };
  const floatingElement = floating();
  if (!content() || !floatingElement) {
    throw new TypeError('Popup DOM binding requires content and floating elements.');
  }

  const layer = platform.layers.register({
    id: `${options.id}-layer`,
    element: content,
    insideElements: () => [trigger(), reference(), floating(), ...(options.insideElements?.() ?? [])],
    enabled: false,
    dismissOnPointerOutside: options.closeOnPointerOutside ?? true,
    dismissOnFocusOutside: options.closeOnFocusOutside ?? true,
    dismissOnEscape: options.closeOnEscape ?? true,
    onDismiss: () => options.setOpen(false),
  });
  try {
    const portalNode = options.portalNode ?? floatingElement;
    if (!options.portalDisabled && !options.portalManagedExternally) {
      portal = createUIFnPortal(scope, {
        id: `${options.id}-portal`,
        node: portalNode,
        target: options.portalTarget,
        deferTarget: true,
        environment: options.portalEnvironment,
        registerBranch(element) {
          return layer.addBranch(element);
        },
      });
    }

    if (reference() && floating()) {
      positioner = createUIFnPositioner(scope, {
        reference,
        floating,
        placement: options.placement ?? 'bottom-start',
        strategy: options.strategy ?? 'fixed',
        sideOffset: options.sideOffset ?? 6,
        collisionPadding: options.collisionPadding ?? 8,
        autoUpdate: true,
        onUpdate(result) {
          const node = floating();
          if (!node) return;
          node.dataset.side = result.placement.split('-')[0] ?? 'bottom';
          node.dataset.align = result.placement.split('-')[1] ?? 'center';
          if (options.matchReferenceWidth) {
            const referenceWidth = reference()?.getBoundingClientRect().width ?? 0;
            if (referenceWidth > 0) node.style.minInlineSize = stableWidth(referenceWidth);
          }
        },
      });
    }
  } catch (error) {
    positioner?.destroy();
    portal?.destroy();
    layer.destroy();
    throw error;
  }

  const openResources = () => {
    layer.bringToFront();
    portal?.refreshContext();
    revealPending = true;
    cancelDeferredStart();
    const floatingNode = floating();
    releasePopup = mountPopup(scope, trigger() ?? reference(), floatingNode);
    if (floatingNode) delete floatingNode.dataset.uifnPositioned;
    // Frameworks publish controller state before committing `hidden=false`.
    // Defer one task so Floating UI measures the visible, portalled surface.
    cancelDeferredStart = scope.setTimeout(() => {
      cancelDeferredStart = () => undefined;
      if (!destroyed && options.getOpen(controller.getState())) {
        positioner?.start();
        const positioned = positioner?.update() ?? Promise.resolve();
        // The popup's height is capped once it is positioned: show the highlighted option then.
        void positioned.then(revealAfterPositioning, (error) => scope.environment.error(error));
      }
    }, 0);
  };

  const refreshOpenResources = () => {
    cancelDeferredStart();
    // Framework commits can re-project a part's `style` attribute after core
    // publishes a value update. Rebind after that commit so imperative
    // Floating UI coordinates are re-applied to the current reference and
    // floating nodes instead of leaving an open popup in normal document flow.
    cancelDeferredStart = scope.setTimeout(() => {
      cancelDeferredStart = scope.requestAnimationFrame(() => {
        cancelDeferredStart = () => undefined;
        if (destroyed || !options.getOpen(controller.getState())) return;
        positioner?.stop();
        positioner?.start();
        const positioned = positioner?.update() ?? Promise.resolve();
        void positioned.then(revealAfterPositioning, (error) => scope.environment.error(error));
      });
    }, 0);
  };

  const closeResources = () => {
    cancelDeferredStart();
    cancelDeferredStart = () => undefined;
    cancelReveal();
    cancelReveal = () => undefined;
    keyDown = null;
    revealPending = false;
    positioner?.stop();
    const floatingNode = floating();
    if (floatingNode) delete floatingNode.dataset.uifnPositioned;
    const contentElement = content();
    if (
      options.restoreFocus !== false
      && contentElement?.contains(scope.getActiveElement())
    ) {
      trigger()?.focus({ preventScroll: true });
    }
    releasePopup();
  };

  const sync = () => {
    if (destroyed) return;
    if (portal && !portal.mounted && !options.portalDisabled && typeof options.portalTarget === 'function') {
      try {
        portal.update({});
      } catch (error) {
        destroy();
        throw error;
      }
      if (!portal.mounted) return;
    }
    const nextOpen = options.getOpen(controller.getState());
    layer.update({
      enabled: nextOpen,
      dismissOnPointerOutside: options.closeOnPointerOutside ?? true,
      dismissOnFocusOutside: options.closeOnFocusOutside ?? true,
      dismissOnEscape: options.closeOnEscape ?? true,
    });
    if (nextOpen && !open) openResources();
    else if (nextOpen && open) {
      // The root's size or density may have changed while the popup is open.
      portal?.refreshContext();
      refreshOpenResources();
      // `eventPhase` is 0 once dispatch ends, so only a change made while the keydown is
      // being handled counts as a keyboard move.
      if (keyDown?.eventPhase) {
        revealPending = true;
        revealHighlighted();
      }
    }
    else if (!nextOpen && open) closeResources();
    open = nextOpen;
  };

  // Registered once every other resource exists, so a setup that throws leaves no listener.
  // Record keydowns aimed at the popup before the primitive's handler moves the highlight, so
  // only keyboard moves scroll: a pointer resting over the list must not scroll it.
  const releaseKeyDown = options.getHighlightedElement
    ? scope.on('keydown', (event) => {
      if (!open) return;
      // The composed path lists every ancestor, including a trigger inside a shadow root, where
      // `target` is only the shadow host.
      const path = event.composedPath();
      const entries: readonly EventTarget[] = path.length > 0 ? path : event.target ? [event.target] : [];
      const nodes = [trigger(), reference(), content()];
      if (entries.some((entry) => nodes.includes(entry as HTMLElement))) keyDown = event;
    }, { capture: true })
    : () => undefined;

  const unsubscribe = controller.subscribe(sync, { emitInitial: false });
  try {
    sync();
  } catch (error) {
    destroy();
    throw error;
  }

  return {
    get open() {
      return open;
    },
    get destroyed() {
      return destroyed;
    },
    update: sync,
    destroy,
  };

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cancelDeferredStart();
    unsubscribe();
    releaseKeyDown();
    closeResources();
    positioner?.destroy();
    portal?.destroy();
    layer.destroy();
  }
}
