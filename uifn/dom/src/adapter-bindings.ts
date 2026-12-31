import type { UIFnController } from '@uifn/core/controller';
import { isUIFnFocusable } from './focusable';
import { createUIFnRangeGestureDriverBinding, uifnScrollAreaGestureDriver, type UIFnRangeGestureDriver } from './gesture';
import {
  createUIFnMenuDomBinding,
  createUIFnNavigationMenuDomBinding,
  createUIFnRovingFocusDomBinding,
} from './navigation';
import { createUIFnOverlayDomBinding } from './overlay';
import type { UIFnDomPlatform } from './platform';
import { trackUIFnPointer } from './pointer';
import { createUIFnPopupDomBinding } from './popup';
import type { UIFnPortalEnvironment, UIFnPortalTarget } from './portal';
import { queryUIFnSelector } from './selector';

export { createUIFnDeferredPortal as createUIFnPortalForAdapter } from './portal';

// The DOM wiring the headless adapters (@uifn/react, @uifn/svelte, @uifn/solid) install for a mounted primitive.
// Each generated definition lists the installers its primitive needs, with that primitive's parts and state keys
// as arguments, so an installer never branches on a primitive name and a one-primitive app bundles only the
// installers, descriptors and gesture driver it uses.

type AnyRecord = Record<string, unknown>;

/** The part of an adapter's primitive bridge that the installers read. */
export interface UIFnAdapterDomBridge {
  readonly definition: { readonly name: string };
  getElement(part: string, value?: unknown): HTMLElement | null;
  getElementEntries(part: string): ReadonlyArray<{ value: string; element: HTMLElement }>;
  /** The `container` the app gave a part. */
  getPortalTarget?(part: string): UIFnPortalTarget | null | undefined;
}

export interface UIFnAdapterDomBindingHandle {
  destroy(): void;
}

export interface UIFnAdapterDomBindingContext<TBridge extends UIFnAdapterDomBridge = UIFnAdapterDomBridge> {
  readonly bridge: TBridge;
  readonly controller: UIFnController<AnyRecord, AnyRecord, AnyRecord, AnyRecord> | null;
  readonly platform: UIFnDomPlatform;
  readonly root: HTMLElement;
  /** True when the adapter, or a registered portal part, owns where the floating content is mounted. */
  readonly portalManagedExternally: boolean;
  readonly portalReady?: () => boolean;
  /** The environment the primitive's root was given; it holds the default portal container. */
  readonly portalEnvironment?: UIFnPortalEnvironment;
  /** True when the adapter can register compound children after the controller became active (Svelte). */
  readonly lateChildRegistration?: boolean;
  /**
   * True when the adapter lets ContextMenu content that the application composes scroll while it is taller
   * than the viewport (React).
   */
  readonly contextMenuViewport?: boolean;
  /** Registers a created binding; the adapter destroys registered bindings in reverse order. */
  readonly add: (binding: UIFnAdapterDomBindingHandle) => void;
}

/** Wires one kind of @uifn/dom behavior for a mounted primitive. */
export interface UIFnAdapterDomBinding {
  (context: UIFnAdapterDomBindingContext): void;
  /** Set by a binding that portals its popup, for an adapter whose framework has to own that portal. */
  readonly popup?: {
    /** The part without which the popup stays in place, unless the app gave a container. */
    readonly trigger?: string;
  };
}

function firstElement(bridge: UIFnAdapterDomBridge, parts: readonly string[]): HTMLElement | null {
  for (const part of parts) {
    const element = bridge.getElement(part);
    if (element) return element;
  }
  return null;
}

/** Where a binding portals floating content that has no portal part: the outermost floating part's container wins. */
function portalPlacement({ bridge, portalEnvironment, portalManagedExternally }: UIFnAdapterDomBindingContext) {
  return {
    portalTarget: bridge.getPortalTarget?.('positioner') ?? bridge.getPortalTarget?.('content') ?? undefined,
    portalEnvironment,
    portalManagedExternally,
  };
}

type OverlayTrigger = (context: UIFnAdapterDomBindingContext, content: HTMLElement) => HTMLElement | null;

function overlayBinding(trigger: OverlayTrigger): UIFnAdapterDomBinding {
  return Object.assign((context: UIFnAdapterDomBindingContext) => {
    const { bridge, controller, platform, add } = context;
    const content = bridge.getElement('content');
    if (!content || !controller) return;
    add(createUIFnOverlayDomBinding({
      platform,
      controller: controller as never,
      content,
      trigger: () => trigger(context, content),
      positioner: () => bridge.getElement('positioner'),
      arrow: () => bridge.getElement('arrow'),
      portalNode: bridge.getElement('portal') ?? bridge.getElement('positioner') ?? content,
      portalReady: context.portalReady,
      ...portalPlacement(context),
      validateAccessibleName: true,
    }));
  }, { popup: {} });
}

/** Modal and non-modal overlays whose focus returns to the `trigger` part. */
export const uifnOverlayAdapterBinding: UIFnAdapterDomBinding = /* @__PURE__ */ overlayBinding(
  ({ bridge }) => bridge.getElement('trigger'),
);

/** An overlay anchored to the element the current tour step targets by selector. */
export const uifnTourOverlayAdapterBinding: UIFnAdapterDomBinding = /* @__PURE__ */ overlayBinding(
  ({ controller }, content) => {
    const target = (controller?.getState().currentStep as { target?: unknown } | undefined)?.target;
    return typeof target === 'string' ? queryUIFnSelector<HTMLElement>(content.ownerDocument, target) : null;
  },
);

export const uifnMenuAdapterBinding: UIFnAdapterDomBinding = (context) => {
  const { bridge, controller, platform, add, contextMenuViewport } = context;
  const trigger = bridge.getElement('trigger');
  const content = bridge.getElement('content');
  if (!controller || !trigger || !content) return;
  add(createUIFnMenuDomBinding({
    platform,
    controller: controller as never,
    id: content.id,
    trigger,
    content,
    positioner: () => bridge.getElement('positioner'),
    ...portalPlacement(context),
    getItemElement: (id) => bridge.getElement('item', id),
    getSubmenuContentElement: contextMenuViewport ? (id) => bridge.getElement('submenuContent', id) : undefined,
  }));
};

export const uifnNavigationMenuAdapterBinding: UIFnAdapterDomBinding = ({ bridge, controller, platform, add }) => {
  if (!controller) return;
  add(createUIFnNavigationMenuDomBinding({
    platform,
    controller: controller as never,
    getTriggerElement: (id) => bridge.getElement('trigger', id),
  }));
};

export interface UIFnAdapterPopupParts {
  /** The part that opens and closes the popup. */
  readonly trigger: string;
  /** The focus owner to use when a compound's trigger is omitted. */
  readonly fallbackTrigger?: string;
  /** The parts the popup is positioned against; the first registered one wins. */
  readonly reference: readonly string[];
  /** Additional parts that count as inside for dismissal even when rendered as siblings. */
  readonly insideParts?: readonly string[];
  /** Size the popup to the reference element's width. */
  readonly matchReferenceWidth?: boolean;
  /**
   * The state key holding the highlighted option's value and the value-scoped part that renders
   * it, so the popup keeps that option in view while the keyboard moves the highlight.
   */
  readonly highlight?: { readonly stateKey: string; readonly part: string };
}

export function createUIFnPopupAdapterBinding(parts: UIFnAdapterPopupParts): UIFnAdapterDomBinding {
  return Object.assign((context: UIFnAdapterDomBindingContext) => {
    const { bridge, controller, platform, root, add } = context;
    if (!controller) return;
    const setOpen = controller.actions.setOpen;
    const trigger = () => bridge.getElement(parts.trigger)
      ?? (parts.fallbackTrigger ? bridge.getElement(parts.fallbackTrigger) : null);
    const reference = () => firstElement(bridge, parts.reference);
    const insideParts = parts.insideParts;
    const placement = portalPlacement(context);
    if (!bridge.getElement('content') || !trigger() || !reference() || typeof setOpen !== 'function') return;
    add(createUIFnPopupDomBinding({
      platform,
      controller: controller as never,
      id: root.id || `${bridge.definition.name.toLowerCase()}-popup`,
      trigger,
      reference,
      insideElements: insideParts && (() => insideParts.map((part) => bridge.getElement(part))),
      content: () => bridge.getElement('content'),
      positioner: () => bridge.getElement('positioner'),
      portalNode: bridge.getElement('portal') ?? bridge.getElement('positioner'),
      ...placement,
      // Input-only compositions keep their popup in place, including inside native dialogs, unless the app gave a container.
      portalDisabled: bridge.getElement(parts.trigger) === null && placement.portalTarget === undefined,
      placement: 'bottom-start',
      matchReferenceWidth: parts.matchReferenceWidth === true,
      getHighlightedElement: parts.highlight
        ? () => {
          const key = controller.getState()[parts.highlight!.stateKey];
          return key === null || key === undefined ? null : bridge.getElement(parts.highlight!.part, String(key));
        }
        : undefined,
      getOpen: (state: AnyRecord) => state.open === true,
      setOpen: (next: boolean) => (setOpen as (value: boolean) => void)(next),
    }));
  }, { popup: { trigger: parts.trigger } });
}

/** A roving-focus target whose active key is one state field and whose elements are value-scoped parts. */
export interface UIFnAdapterRovingParts {
  readonly stateKey: string;
  readonly parts: readonly string[];
  /** Mounted value-scoped parts that populate the collection. */
  readonly collectionParts?: readonly string[];
}

/** A roving-focus target whose active key or parts depend on more than one state field. */
export interface UIFnAdapterRovingTarget {
  getActiveKey(state: AnyRecord): string | null;
  getParts(state: AnyRecord): readonly string[];
  /** Look elements up by part and active key (true) or by part alone (false). */
  readonly valueScoped: boolean;
  /** Whether a binding created while the primitive is already active moves focus to the active element. */
  focusOnLateRegistration?(state: AnyRecord): boolean;
}

function rovingTarget(target: UIFnAdapterRovingParts | UIFnAdapterRovingTarget): UIFnAdapterRovingTarget {
  if ('getActiveKey' in target) return target;
  return {
    getActiveKey: (state) => String(state[target.stateKey] ?? '') || null,
    getParts: () => target.parts,
    valueScoped: true,
  };
}

export function createUIFnRovingFocusAdapterBinding(
  target: UIFnAdapterRovingParts | UIFnAdapterRovingTarget,
): UIFnAdapterDomBinding {
  const roving = rovingTarget(target);
  const collectionParts = 'collectionParts' in target ? target.collectionParts : undefined;
  return ({ bridge, controller, platform, root, add, lateChildRegistration }) => {
    if (!controller) return;
    if (collectionParts) {
      const { syncMountedItems, focusItem } = controller.actions;
      if (typeof syncMountedItems === 'function') {
        const { scope } = platform;
        const displayCheck = scope.document.documentElement.getClientRects().length === 0 ? 'none' : 'full';
        const getControls = (parts = collectionParts) => parts.flatMap((part) => bridge.getElementEntries(part)
          .map((entry) => ({ ...entry, part })))
          .filter(({ element }) => root.contains(element));
        let hadEnabledControl = true;
        const syncItems = () => {
          const byValue = new Map<string, { value: string; element: HTMLElement; part: string; disabled: boolean }>();
          for (const control of getControls()) {
            const { value, element } = control;
            const disabled = element.matches('[aria-disabled="true"]') || root.contains(element.closest('[hidden]'))
              || !isUIFnFocusable(element, { displayCheck });
            const previous = byValue.get(value);
            if (!previous || (previous.disabled && !disabled)) byValue.set(value, { ...control, disabled });
          }
          const controls = [...byValue.values()]
            .sort((left, right) => left.element === right.element ? 0
              : (left.element.compareDocumentPosition(right.element) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
          syncMountedItems(controls.map(({ value, part, disabled }) => ({ id: value, part, disabled })));
          const hasEnabledControl = controls.some(({ disabled }) => !disabled);
          if (hasEnabledControl && !hadEnabledControl) {
            // A closing dialog makes the toolbar available and returns focus to the button that opened it before this
            // runs. That focus was ignored while every control was unavailable, so the Tab stop catches up here.
            const { activeElement } = root.getRootNode() as Document | ShadowRoot;
            const focused = controls.find(({ element, disabled }) => !disabled && element === activeElement);
            if (focused && typeof focusItem === 'function') focusItem(focused.value);
          }
          hadEnabledControl = hasEnabledControl;
        };
        syncItems();
        const disconnect = scope.observeMutation(root, syncItems, {
          subtree: true,
          childList: true,
          attributeFilter: ['disabled', 'aria-disabled', 'hidden', 'inert', 'class', 'style'],
        }, true);
        add({ destroy: disconnect });
        // Any ancestor attribute can match a CSS rule that hides or shows the toolbar, such as data-state toggling
        // visibility, which changes no box size. The binding never writes to ancestors, so this cannot loop.
        for (let ancestor = root.parentElement; ancestor; ancestor = ancestor.parentElement) {
          add({ destroy: scope.observeMutation(ancestor, syncItems, { attributes: true }, true) });
        }
        // A fade keeps visibility at its old value when the attribute above changes, so check again once it ends.
        const treeRoot = root.getRootNode();
        const syncAfterMotion = (event: Event) => {
          const target = event.target as Node;
          if (!target.contains(root) && !root.contains(target)) return;
          if ('propertyName' in event && event.propertyName !== 'visibility') return;
          syncItems();
        };
        const motionEnds = ['transitionend', 'transitioncancel', 'animationend', 'animationcancel'];
        for (const type of motionEnds) treeRoot.addEventListener(type, syncAfterMotion, true);
        add({ destroy: scope.track('listener', () => {
          for (const type of motionEnds) treeRoot.removeEventListener(type, syncAfterMotion, true);
        }) });
        // A CSS rule can change the box without changing the DOM, such as at a media query breakpoint.
        for (const { element } of getControls()) {
          add({ destroy: scope.observeResize(element, syncItems, true) });
        }
        scope.window.addEventListener('resize', syncItems);
        add({ destroy: scope.track('listener', () => scope.window.removeEventListener('resize', syncItems)) });
        const blockDisabledButton = (event: Event) => {
          const path = event.composedPath();
          if (!path.includes(root) || !getControls(['button']).some(({ element }) => (
            path.includes(element) && element.matches(':disabled, [disabled], [aria-disabled="true"]')
          ))) return;
          event.preventDefault();
          event.stopPropagation();
        };
        add({ destroy: scope.on('click', blockDisabledButton, true) });
        add({ destroy: scope.on('auxclick', blockDisabledButton, true) });
      }
    }
    add(createUIFnRovingFocusDomBinding({
      platform,
      controller,
      getActiveKey: (state) => roving.getActiveKey(state as AnyRecord),
      getElement: (key) => roving.getParts(controller.getState())
        .map((part) => roving.valueScoped ? bridge.getElement(part, key) : bridge.getElement(part))
        .find((element) => element && (!collectionParts || element.tabIndex === 0)) ?? null,
      // A late-registered child of an already open primitive keeps the focus job its first binding started.
      focusInitial: lateChildRegistration === true && roving.focusOnLateRegistration?.(controller.getState()) === true,
    }));
  };
}

export const uifnMenubarRovingTarget: UIFnAdapterRovingTarget = {
  getActiveKey: (state) => String(state.value ? state.activeItem ?? '' : state.focusedMenu ?? '') || null,
  getParts: (state) => state.value ? ['item', 'submenuTrigger'] : ['trigger'],
  valueScoped: true,
  focusOnLateRegistration: (state) => Boolean(state.value),
};

export const uifnEditableRovingTarget: UIFnAdapterRovingTarget = {
  getActiveKey: (state) => state.editing ? 'input' : 'preview',
  getParts: (state) => state.editing ? ['input'] : ['preview'],
  valueScoped: false,
};

export const uifnPinInputRovingTarget: UIFnAdapterRovingTarget = {
  getActiveKey: (state) => String(Math.max(0, Number(state.valueLength ?? 0) - (state.completed ? 1 : 0))),
  getParts: () => ['input'],
  valueScoped: true,
};

/** Keeps the closed trigger focusable; the open popup owns focus. */
export const uifnPopupTriggerRovingTarget: UIFnAdapterRovingTarget = {
  getActiveKey: (state) => state.open ? null : 'trigger',
  getParts: () => ['trigger'],
  valueScoped: false,
};

export interface UIFnAdapterGestureParts {
  /** Parts that are each one gesture surface. */
  readonly parts?: readonly string[];
  /** Many-parts whose registered elements are each a gesture surface for their value. */
  readonly entries?: readonly string[];
  /** Pass entry values to the gesture as numbers. */
  readonly numericEntryValues?: boolean;
}

/** Binds every gesture surface of a primitive to that primitive's `driver` (for example uifnSliderGestureDriver). */
export function createUIFnRangeGestureAdapterBinding(
  driver: UIFnRangeGestureDriver,
  surfaces: UIFnAdapterGestureParts,
): UIFnAdapterDomBinding {
  return ({ bridge, controller, platform, add }) => {
    if (!controller) return;
    const targets: Array<{ value?: unknown; element: HTMLElement }> = [];
    for (const part of surfaces.parts ?? []) {
      const element = bridge.getElement(part);
      if (element) targets.push({ element });
    }
    for (const part of surfaces.entries ?? []) {
      for (const { value, element } of bridge.getElementEntries(part)) {
        targets.push({ element, value: surfaces.numericEntryValues ? Number(value) : value });
      }
    }
    for (const target of targets) {
      add(createUIFnRangeGestureDriverBinding({
        scope: platform.scope,
        driver,
        element: target.element,
        value: target.value,
        controller: controller as never,
      }));
    }
  };
}

export interface UIFnAdapterStickyHeaderParts {
  /** The part whose first row sticks to the top of the scrolling root. */
  readonly header: string;
  /** The custom property on the root that carries the first header row's rendered height. */
  readonly property: string;
}

/**
 * Publishes the rendered height of a sticky header row on the root, so its scroll padding clears a header that
 * outgrew its nominal size. Without layout (server rendering, a hidden root) the property is absent.
 *
 * Firefox does not scroll a focused control that is already partly in view, even when the scroll padding says the
 * header covers it, so keyboard focus that stops under the header is scrolled clear by the root itself.
 */
export function createUIFnStickyHeaderAdapterBinding(parts: UIFnAdapterStickyHeaderParts): UIFnAdapterDomBinding {
  return ({ bridge, platform, root, add }) => {
    const header = bridge.getElement(parts.header);
    if (!header) return;
    const sync = (): void => {
      const cells = header.querySelector('tr')?.children ?? [];
      const height = Math.max(0, ...Array.from(cells, (cell) => (cell as HTMLElement).offsetHeight || 0));
      const next = height > 0 ? `${height}px` : '';
      if (root.style.getPropertyValue(parts.property) === next) return;
      if (next) root.style.setProperty(parts.property, next);
      else root.style.removeProperty(parts.property);
    };
    sync();
    const row = header.querySelector('tr');
    const { modality, scope } = platform;
    const reveal = (target: Element): void => {
      // Without a sticky header's scroll padding this is NaN (auto) or 0, and nothing is covered.
      const padding = Number.parseFloat(scope.window.getComputedStyle(root).scrollPaddingTop);
      const covered = root.getBoundingClientRect().top + root.clientTop + padding - target.getBoundingClientRect().top;
      if (covered > 0) root.scrollBy({ top: -covered, behavior: 'instant' });
    };
    let cancelReveal = (): void => undefined;
    const releases = [
      scope.on('focusin', (event) => {
        const target = event.target as Element;
        // Focus has moved on from the control a waiting scroll was for.
        cancelReveal();
        // A pointer already reached its target; scrolling would move it from under the press.
        if (!modality.focusVisible || target === root || !root.contains(target)) return;
        if (header.querySelector('tr')?.contains(target)) return;
        // The browser's own focus scrolling comes first.
        cancelReveal = scope.requestAnimationFrame(() => reveal(target));
      }),
      platform.scope.observeResize(header, sync, true),
      // Rows can trade height without resizing the header around them.
      ...(row ? [platform.scope.observeResize(row, sync, true)] : []),
      // An adapter that rewrites the root's style attribute drops the property.
      platform.scope.observeMutation(root, sync, { attributes: true, attributeFilter: ['style'] }, true),
    ];
    add({
      destroy() {
        cancelReveal();
        releases.forEach((release) => release());
        root.style.removeProperty(parts.property);
      },
    });
  };
}

export interface UIFnAdapterScrollViewportParts {
  /** The part that scrolls. */
  readonly viewport: string;
  /** The many-part whose elements are the custom scrollbars. */
  readonly scrollbar: string;
}

interface ScrollViewportState {
  readonly status: string;
  readonly dir: 'ltr' | 'rtl';
  readonly scrollHideDelay: number;
  readonly viewport: Readonly<Record<
    'scrollTop' | 'scrollLeft' | 'scrollHeight' | 'scrollWidth' | 'clientHeight' | 'clientWidth',
    number
  >>;
}

const SCROLLBAR_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End']);
const NATIVE_SCROLLBARS = 'data-uifn-native-scrollbars';
const CHECKING_SCROLLBARS = 'data-uifn-checking-scrollbars';

/**
 * Keeps custom scrollbars and the viewport they stand for in step: the viewport's sizes and scroll position go to
 * the controller, and a position the controller sets itself (a thumb drag, a scrollbar key) scrolls the viewport.
 */
export function createUIFnScrollViewportAdapterBinding(parts: UIFnAdapterScrollViewportParts): UIFnAdapterDomBinding {
  return ({ bridge, controller, platform, root, add }) => {
    const viewport = bridge.getElement(parts.viewport);
    if (!controller || !viewport) return;
    const { scope } = platform;
    const { window } = scope;
    const actions = controller.actions as Record<
      'setViewportMetrics' | 'onViewportScroll' | 'endInteraction',
      (value?: unknown) => void
    >;
    const state = () => controller.getState() as unknown as ScrollViewportState;
    let reading = false;
    const report = (update: () => void): void => {
      reading = true;
      try { update(); } finally { reading = false; }
    };

    // The controller owns thumb direction. Only the viewport's CSS direction determines the sign of scrollLeft.
    const readScrollLeft = (direction: string): number =>
      Math.max(0, direction === 'rtl' ? -viewport.scrollLeft : viewport.scrollLeft);
    let viewportDirection: string | undefined;
    const measure = (): string | undefined => {
      const { clientHeight, clientWidth } = viewport;
      if (clientHeight === 0 && clientWidth === 0 && viewport.getClientRects().length === 0) {
        // Keep the last metrics while there is no layout box and read the offset again when it returns.
        viewportDirection = undefined;
        return;
      }
      const { direction, overflowX, overflowY } = window.getComputedStyle(viewport);
      const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll';
      const metrics = {
        clientHeight,
        clientWidth,
        // An axis nobody can scroll gets no bar, however much content it cuts off.
        scrollHeight: scrolls(overflowY) ? viewport.scrollHeight : clientHeight,
        scrollWidth: scrolls(overflowX) ? viewport.scrollWidth : clientWidth,
      };
      const known = state().viewport;
      if (direction !== viewportDirection || (Object.keys(metrics) as Array<keyof typeof metrics>).some((key) => metrics[key] !== known[key])) {
        viewportDirection = direction;
        report(() => actions.setViewportMetrics({ ...metrics, direction, scrollTop: viewport.scrollTop, scrollLeft: readScrollLeft(direction) }));
      }
      return direction;
    };

    let cancelIdle = (): void => undefined;
    const settle = (): void => {
      cancelIdle();
      if (state().status !== 'scrolling') return;
      cancelIdle = scope.setTimeout(() => {
        if (state().status === 'scrolling') actions.endInteraction();
      }, state().scrollHideDelay);
    };
    const follow = (): boolean => {
      const direction = measure();
      if (direction === undefined) return false;
      const left = readScrollLeft(direction);
      const known = state().viewport;
      // The browser rounds a position the controller set, so its echo can be off by less than a pixel.
      if (Math.abs(viewport.scrollTop - known.scrollTop) >= 1 || Math.abs(left - known.scrollLeft) >= 1) {
        report(() => actions.onViewportScroll({ top: viewport.scrollTop, left }));
      }
      settle();
      return true;
    };

    const rendered = (element: Element): boolean => {
      if (element.matches('[hidden], [data-uifn-unstyled="true"]')) return false;
      const { width, height } = element.getBoundingClientRect();
      const { opacity, visibility, pointerEvents } = window.getComputedStyle(element);
      return width > 0 && height > 0 && opacity !== '0' && visibility === 'visible' && pointerEvents !== 'none';
    };
    const customBarsActive = () => !root.hasAttribute(NATIVE_SCROLLBARS) && rendered(root) && rendered(viewport);
    const barFromPath = (path: EventTarget[]) => bridge.getElementEntries(parts.scrollbar)
      .find(({ element }) => path.includes(element));
    let disposed = false;
    let cancelTrackDrag: (() => void) | undefined;
    const onTrackPress = (event: PointerEvent): void => {
      if (event.defaultPrevented || event.button !== 0) return;
      const path = event.composedPath();
      const bar = barFromPath(path);
      if (!bar || !customBarsActive() || !rendered(bar.element)) return;
      const thumb = bridge.getElement('thumb', bar.value);
      if (!thumb || path.includes(thumb) || !rendered(thumb) || !follow()) return;

      event.preventDefault();
      cancelTrackDrag?.();
      bar.element.focus({ preventScroll: true });
      if (disposed) return;
      const context = {
        actions,
        element: thumb,
        value: bar.value,
        getState: () => controller.getState(),
        now: () => scope.environment.now(),
        centerOnPointer: true,
      };
      const { handle } = uifnScrollAreaGestureDriver;
      // Keep a single finger's drag on the track from becoming a native pan.
      const preventTouchPan = (moveEvent: TouchEvent) => {
        if (moveEvent.cancelable && moveEvent.touches.length === 1 && customBarsActive()) moveEvent.preventDefault();
      };
      if (event.pointerType === 'touch') bar.element.addEventListener('touchmove', preventTouchPan, { passive: false });
      const finish = (endEvent: PointerEvent, phase: 'end' | 'cancel') => {
        bar.element.removeEventListener('touchmove', preventTouchPan);
        cancelTrackDrag = undefined;
        handle(context, endEvent, phase);
      };
      const tracker = trackUIFnPointer(scope, event, {
        captureTarget: bar.element,
        onMove(moveEvent) {
          if (customBarsActive() && rendered(bar.element) && rendered(thumb)) handle(context, moveEvent, 'move');
          else cancelTrackDrag?.();
        },
        onEnd: (endEvent) => finish(endEvent, 'end'),
        onCancel: (cancelEvent) => finish(cancelEvent, 'cancel'),
      });
      cancelTrackDrag = () => {
        tracker.destroy();
        finish(event, 'cancel');
      };
      handle(context, event, 'start');
    };
    const onWheel = (event: WheelEvent): void => {
      if (!event.cancelable || event.defaultPrevented || event.ctrlKey) return;
      const path = event.composedPath();
      if (path.includes(viewport)) return;
      const surface = barFromPath(path)?.element ?? bridge.getElement('corner');
      if (!surface || !path.includes(surface) || !customBarsActive() || !rendered(surface) || !follow()) return;

      // Read the unit first, because some browsers use it to decide which units to expose for the deltas.
      const mode = event.deltaMode;
      let { deltaX, deltaY } = event;
      if (event.shiftKey && deltaX === 0) [deltaX, deltaY] = [deltaY, 0];
      if (mode === 1) {
        const { lineHeight, fontSize } = window.getComputedStyle(viewport);
        const line = Number.parseFloat(lineHeight) || Number.parseFloat(fontSize);
        deltaX *= line;
        deltaY *= line;
      } else if (mode === 2) {
        deltaX *= viewport.clientWidth;
        deltaY *= viewport.clientHeight;
      }
      const { scrollTop: top, scrollLeft: left } = viewport;
      const metrics = state().viewport;
      if (metrics.scrollWidth <= metrics.clientWidth) deltaX = 0;
      if (metrics.scrollHeight <= metrics.clientHeight) deltaY = 0;
      if (deltaX === 0 && deltaY === 0) return;
      viewport.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' });
      if (viewport.scrollLeft !== left || viewport.scrollTop !== top) event.preventDefault();
    };
    let lastGutterFit: string | undefined;
    const syncFallback = (allowGutterFit = false): void => {
      const { viewport: metrics } = state();
      // Unmask only the overlays for this read. Changing the viewport's gutters here can clamp its scroll offset.
      const checking = root.hasAttribute(NATIVE_SCROLLBARS);
      if (checking) root.setAttribute(CHECKING_SCROLLBARS, '');
      const bars = bridge.getElementEntries(parts.scrollbar);
      const usable = (axis: string) => bars.some(({ value, element }) => value === axis && element.parentElement === root
        && rendered(element) && Array.from(element.children).some((thumb) =>
          thumb.matches(`[data-uifn-component="scroll-area"][data-uifn-part="thumb"][data-orientation="${axis}"]`) && rendered(thumb)));
      const overflowsY = metrics.scrollHeight > metrics.clientHeight;
      const overflowsX = metrics.scrollWidth > metrics.clientWidth;
      let vertical = false;
      let horizontal = false;
      try {
        vertical = overflowsY && usable('vertical');
        horizontal = overflowsX && usable('horizontal');
      } finally {
        if (checking) root.removeAttribute(CHECKING_SCROLLBARS);
      }
      const fallback = (overflowsY && !vertical) || (overflowsX && !horizontal);
      if (!fallback) lastGutterFit = undefined;

      if (allowGutterFit && fallback && (vertical || horizontal)) {
        const css = window.getComputedStyle(viewport);
        if (css.scrollbarWidth === 'thin') {
          // Borders are outside the client box, while the native gutters would disappear with custom bars.
          const clientWidth = viewport.offsetWidth - Math.round(parseFloat(css.borderLeftWidth) + parseFloat(css.borderRightWidth));
          const clientHeight = viewport.offsetHeight - Math.round(parseFloat(css.borderTopWidth) + parseFloat(css.borderBottomWidth));
          const fits = (vertical || metrics.scrollHeight <= clientHeight)
            && (horizontal || metrics.scrollWidth <= clientWidth);
          const nativeLayout = [metrics.clientWidth, metrics.clientHeight, metrics.scrollWidth, metrics.scrollHeight].join(':');
          // If content still overflows after reflow, keep the native bar for this layout instead of retrying.
          if (fits && nativeLayout !== lastGutterFit) {
            lastGutterFit = nativeLayout;
            report(() => actions.setViewportMetrics({
              ...metrics,
              clientWidth: horizontal ? metrics.clientWidth : clientWidth,
              clientHeight: vertical ? metrics.clientHeight : clientHeight,
              direction: css.direction,
              scrollTop: viewport.scrollTop,
              scrollLeft: readScrollLeft(css.direction),
            }));
            root.toggleAttribute(NATIVE_SCROLLBARS, false);
            return;
          }
        }
      }
      root.toggleAttribute(NATIVE_SCROLLBARS, fallback);
    };

    let cancelMeasure = (): void => undefined;
    const measureSoon = (): void => {
      cancelMeasure();
      cancelMeasure = scope.requestAnimationFrame(() => {
        if (follow()) syncFallback(true);
      });
    };
    // A part can become unusable at the end of motion without changing its observed size.
    const recheckAfterMotion = (event: Event): void => {
      // Probing a native fallback can itself restart overlay transitions.
      if (root.hasAttribute(NATIVE_SCROLLBARS) && (!('propertyName' in event) || event.propertyName !== 'opacity')) return;
      const target = event.target;
      if (bridge.getElementEntries(parts.scrollbar).some(({ element }) => element.parentElement === root && (
        element === target || Array.from(element.children).some((child) => child === target
          && child.matches('[data-uifn-component="scroll-area"][data-uifn-part="thumb"]'))
      ))) measureSoon();
    };
    // One observer catches intrinsic descendant growth even inside a fixed-size Content box.
    const Resize = (window as Window & { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const resizeObserver = Resize ? new Resize(measureSoon) : null;
    const resizeTree = (node: Node, operation: 'observe' | 'unobserve'): void => {
      if (!resizeObserver || node.nodeType !== 1) return;
      const element = node as Element;
      resizeObserver[operation](element);
      element.querySelectorAll('*').forEach((child) => resizeObserver[operation](child));
    };

    // A replacement viewport owns its initial offset, even when its dimensions match the old viewport.
    measure();
    resizeTree(root, 'observe');
    measureSoon();
    let { dir, viewport: { scrollTop, scrollLeft } } = state();
    const unsubscribe = controller.subscribe(() => {
      const next = state();
      const target: ScrollToOptions = { behavior: 'instant' };
      if (next.viewport.scrollTop !== scrollTop) target.top = next.viewport.scrollTop;
      const movedHorizontally = next.viewport.scrollLeft !== scrollLeft;
      if (next.dir !== dir) measureSoon();
      ({ dir, viewport: { scrollTop, scrollLeft } } = next);
      if (reading) return;
      if (movedHorizontally) {
        target.left = window.getComputedStyle(viewport).direction === 'rtl' ? -scrollLeft : scrollLeft;
      }
      if (target.top !== undefined || target.left !== undefined) viewport.scrollTo(target);
      settle();
    }, { emitInitial: false });

    viewport.addEventListener('scroll', follow, { passive: true });
    window.addEventListener('resize', measureSoon);
    const motionEnds = ['transitionend', 'animationend'];
    for (const type of motionEnds) root.addEventListener(type, recheckAfterMotion, true);
    root.addEventListener('pointerdown', onTrackPress);
    root.addEventListener('wheel', onWheel, { passive: false });
    const releases = [
      unsubscribe,
      scope.track('listener', () => viewport.removeEventListener('scroll', follow), 'scroll-viewport'),
      scope.track('listener', () => window.removeEventListener('resize', measureSoon), 'scroll-area-resize'),
      scope.track('observer', () => resizeObserver?.disconnect(), 'scroll-area-layout'),
      scope.track('listener', () => {
        for (const type of motionEnds) root.removeEventListener(type, recheckAfterMotion, true);
      }, 'scroll-area-motion'),
      scope.track('listener', () => {
        root.removeEventListener('pointerdown', onTrackPress);
        root.removeEventListener('wheel', onWheel);
      }, 'scroll-area-input'),
      // The bar's own key handler ran before the event got here; without this the page scrolls along with it.
      scope.on('keydown', (event) => {
        const { altKey, ctrlKey, key, metaKey } = event as KeyboardEvent;
        if (altKey || ctrlKey || metaKey || !SCROLLBAR_KEYS.has(key)) return;
        if (bridge.getElementEntries(parts.scrollbar).some(({ element }) => element === event.target)) event.preventDefault();
      }),
      scope.observeMutation(root, (records) => {
        for (const { removedNodes, addedNodes, type } of records) {
          if (type !== 'childList') continue;
          removedNodes.forEach((node) => resizeTree(node, 'unobserve'));
          addedNodes.forEach((node) => resizeTree(node, 'observe'));
        }
        // Removing a track can restore the native bars through CSS before the scheduled measurement.
        // Clear the remaining overlay in the same mutation callback so it cannot cover the native gutter.
        if (records.some(({ target, type, removedNodes }) => (
          target === root && type === 'childList' && removedNodes.length > 0
        ))) syncFallback();
        if (records.some(({ attributeName }) => attributeName !== NATIVE_SCROLLBARS && attributeName !== CHECKING_SCROLLBARS)) measureSoon();
      }, { childList: true, characterData: true, attributes: true, subtree: true }, true),
      // A stylesheet may hide or reveal a thumb without a mutation inside the area or a resize notification.
      scope.observeMutation(scope.document.head, measureSoon, { childList: true, characterData: true, attributes: true, subtree: true }, true),
    ];
    // A selector on an ancestor can change a thumb's visibility without changing its box.
    for (let ancestor = root.parentElement ?? (root.getRootNode() as ShadowRoot).host; ancestor;
      ancestor = ancestor.parentElement ?? (ancestor.getRootNode() as ShadowRoot).host) {
      releases.push(scope.observeMutation(ancestor, measureSoon, { attributes: true }, true));
    }
    add({
      destroy() {
        disposed = true;
        cancelTrackDrag?.();
        cancelIdle();
        cancelMeasure();
        root.removeAttribute(NATIVE_SCROLLBARS);
        releases.forEach((release) => release());
      },
    });
  };
}
