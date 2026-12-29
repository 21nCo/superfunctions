import type { UIFnController } from '@uifn/core/controller';
import { isUIFnFocusable } from './focusable';
import { createUIFnRangeGestureDriverBinding, type UIFnRangeGestureDriver } from './gesture';
import {
  createUIFnMenuDomBinding,
  createUIFnNavigationMenuDomBinding,
  createUIFnRovingFocusDomBinding,
} from './navigation';
import { createUIFnOverlayDomBinding } from './overlay';
import type { UIFnDomPlatform } from './platform';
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
