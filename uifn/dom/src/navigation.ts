import type {
  MenuController,
  MenuState,
  NavigationMenuController,
  UIFnChangeMeta,
} from '@uifn/core';
import { mountPopup } from './popup-ownership';
import type { UIFnDomPlatform } from './platform';
import type { UIFnDismissableLayerHandle } from './layers';
import type { UIFnFocusScopeHandle } from './focus-scope';
import { createUIFnPortal, type UIFnPortalEnvironment, type UIFnPortalHandle, type UIFnPortalTarget } from './portal';
import { createUIFnPositioner, type UIFnPlacement, type UIFnPositioner, type UIFnVirtualAnchor } from './positioning';
import { createUIFnPresence, type UIFnPresence } from './presence';
import { revealUIFnItemInScrollport } from './scrollport';
import { canUIFnFlyoutLeave, createUIFnContextMenuViewport } from './context-menu-viewport';

type ResolveElement = HTMLElement | (() => HTMLElement | null);

export interface UIFnSubmenuDomElements {
  readonly id: string;
  readonly trigger: ResolveElement;
  readonly content: ResolveElement;
  readonly positioner?: ResolveElement;
}

export interface UIFnMenuDomBindingOptions {
  readonly platform: UIFnDomPlatform;
  readonly controller: Pick<MenuController, 'state' | 'actions' | 'getState' | 'subscribe'>;
  /** Stable per-instance prefix used by DOM-owned layers and portals. */
  readonly id?: string;
  readonly trigger: ResolveElement;
  readonly content: ResolveElement;
  readonly positioner?: ResolveElement;
  readonly portalNode?: Node | null;
  readonly portalTarget?: UIFnPortalTarget;
  /** The environment whose default container applies; the platform scope's when it sets none. */
  readonly portalEnvironment?: UIFnPortalEnvironment;
  readonly portalDisabled?: boolean;
  readonly portalManagedExternally?: boolean;
  /** The complete list of flyouts owned by the binding. Pass an empty list for a context menu with no flyouts to enable viewport scrolling. */
  readonly submenus?: readonly UIFnSubmenuDomElements[];
  readonly getItemElement?: (id: string) => HTMLElement | null;
  /**
   * For a context menu whose rows and flyouts the application renders and positions, instead of `submenus`:
   * finds a submenu's content. The menu then scrolls while it is taller than the viewport.
   */
  readonly getSubmenuContentElement?: (id: string) => HTMLElement | null;
  readonly longPressDelay?: number;
  readonly pointerGraceDelay?: number;
}

export interface UIFnMenuDomBinding {
  readonly open: boolean;
  readonly destroyed: boolean;
  readonly layerIds: readonly string[];
  update(): void;
  destroy(): void;
}

export interface UIFnNavigationMenuDomBindingOptions {
  readonly platform: UIFnDomPlatform;
  readonly controller: Pick<NavigationMenuController, 'state' | 'actions' | 'getState' | 'subscribe'>;
  readonly getTriggerElement?: (id: string) => HTMLElement | null;
}

export interface UIFnNavigationMenuDomBinding {
  readonly destroyed: boolean;
  update(): void;
  destroy(): void;
}

export interface UIFnRovingFocusDomBindingOptions<TState> {
  readonly platform: UIFnDomPlatform;
  readonly controller: {
    getState(): TState;
    subscribe(
      callback: (state: Readonly<TState>, meta?: Readonly<UIFnChangeMeta<any, TState>>) => void,
      options?: { emitInitial?: boolean },
    ): () => void;
  };
  readonly getActiveKey: (state: Readonly<TState>) => string | null;
  readonly getElement: (key: string) => HTMLElement | null;
  readonly focusInitial?: boolean;
}

export interface UIFnRovingFocusDomBinding {
  readonly destroyed: boolean;
  update(): void;
  destroy(): void;
}

interface Point { readonly x: number; readonly y: number }
interface Triangle { readonly a: Point; readonly b: Point; readonly c: Point }

function resolve(value: ResolveElement | undefined): HTMLElement | null {
  return typeof value === 'function' ? value() : value ?? null;
}

function sign(point: Point, first: Point, second: Point): number {
  return (point.x - second.x) * (first.y - second.y)
    - (first.x - second.x) * (point.y - second.y);
}

/** Inclusive triangle test used by every nested menu adapter. */
export function isUIFnPointInPointerGraceTriangle(point: Point, triangle: Triangle): boolean {
  const first = sign(point, triangle.a, triangle.b);
  const second = sign(point, triangle.b, triangle.c);
  const third = sign(point, triangle.c, triangle.a);
  const negative = first < 0 || second < 0 || third < 0;
  const positive = first > 0 || second > 0 || third > 0;
  return !(negative && positive);
}

function graceTriangle(origin: Point, content: DOMRect): Triangle {
  const opensRight = content.left >= origin.x;
  const edge = opensRight ? content.left : content.right;
  return {
    a: origin,
    b: { x: edge, y: content.top - 8 },
    c: { x: edge, y: content.bottom + 8 },
  };
}

function virtualAnchor(state: MenuState): UIFnVirtualAnchor | null {
  if (!state.contextPoint) return null;
  const { x, y } = state.contextPoint;
  return { getBoundingClientRect: () => new DOMRect(x, y, 0, 0) };
}

/**
 * Owns all browser behavior for Menu and ContextMenu. Core remains DOM-free;
 * framework adapters only render controller parts and pass their elements here.
 */
export function createUIFnMenuDomBinding(options: UIFnMenuDomBindingOptions): UIFnMenuDomBinding {
  const { platform, controller, portalTarget } = options;
  platform.scope.assertAlive('create menu DOM binding');
  if (typeof portalTarget !== 'function' || options.portalManagedExternally || options.portalDisabled) {
    return mountMenuBinding(options);
  }
  const target = portalTarget();
  if (target) return mountMenuBinding({ ...options, portalTarget: target });

  // A container ref can be assigned after its menu is registered. Try again on the next commit or controller update.
  let mounted: UIFnMenuDomBinding | undefined;
  let destroyed = false;
  const update = () => {
    if (destroyed) return;
    if (mounted) {
      mounted.update();
      return;
    }
    const target = portalTarget();
    if (!target) return;
    unsubscribe();
    mounted = mountMenuBinding({ ...options, portalTarget: target });
  };
  const unsubscribe = controller.subscribe(update, { emitInitial: false });
  return {
    get open() { return mounted?.open ?? false; },
    get destroyed() { return destroyed; },
    get layerIds() { return mounted?.layerIds ?? []; },
    update,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (mounted) mounted.destroy();
      else unsubscribe();
    },
  };
}

function mountMenuBinding(options: UIFnMenuDomBindingOptions): UIFnMenuDomBinding {
  const cleanups: Array<() => void> = [];
  const dispose = () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  };
  try {
    return installMenuBinding(options, cleanups, dispose);
  } catch (error) {
    dispose();
    throw error;
  }
}

function installMenuBinding(
  options: UIFnMenuDomBindingOptions,
  cleanups: Array<() => void>,
  dispose: () => void,
): UIFnMenuDomBinding {
  const { platform, controller } = options;
  const { scope } = platform;
  const own = <T extends { destroy(): void }>(resource: T): T => {
    cleanups.push(() => resource.destroy());
    return resource;
  };
  const submenus = [...(options.submenus ?? [])];
  let destroyed = false;
  let open = false;
  let releasePopup: () => void = () => undefined;
  let rootFocus: UIFnFocusScopeHandle | null = null;
  let rootPositioner: UIFnPositioner | null = null;
  let rootPresence: UIFnPresence | null = null;
  let portal: UIFnPortalHandle | null = null;
  let cancelLongPress: () => void = () => undefined;
  let cancelGrace: () => void = () => undefined;
  let grace: { id: string; triangle: Triangle } | null = null;
  let touchOrigin: Point | null = null;
  let contextMenuKeyDown: Event | null = null;
  const submenuFocus = new Map<string, UIFnFocusScopeHandle>();
  const submenuPositioners = new Map<string, UIFnPositioner>();

  const trigger = () => resolve(options.trigger);
  const content = () => resolve(options.content);
  const positioner = () => resolve(options.positioner) ?? content();
  const bindingId = options.id?.trim() || controller.getState().primitive.toLowerCase();
  const itemElement = (id: string) => options.getItemElement?.(id)
    ?? Array.from(content()?.querySelectorAll<HTMLElement>('[data-value]') ?? []).find((element) => element.getAttribute('data-value') === id)
    ?? scope.document.getElementById(id);
  const submenuFor = (id: string) => submenus.find((submenu) => submenu.id === id);
  // The highlighted item that has already received focus. An adapter can sync again without a change.
  let focusedItem: string | null = null;
  const focusIsOnMenuControl = () => {
    const active = scope.getActiveElement();
    // A click can focus a disabled item, which the highlight skips.
    if (active?.getAttribute('role')?.startsWith('menuitem')) return false;
    return [content(), ...submenus.map((submenu) => resolve(submenu.content))]
      .some((menu) => menu !== null && menu !== active && menu.contains(active));
  };

  const rootContent = content();
  if (!rootContent) throw new TypeError('Menu DOM binding requires a content element.');
  const layer: UIFnDismissableLayerHandle = own(platform.layers.register({
    id: `${bindingId}-root-layer`,
    element: content,
    enabled: false,
    dismissOnPointerOutside: true,
    dismissOnFocusOutside: true,
    dismissOnEscape: true,
    onDismiss: () => controller.actions.close(),
  }));
  const rootTrigger = trigger();
  if (rootTrigger) cleanups.push(layer.addBranch(rootTrigger));

  const submenuLayers = new Map<string, UIFnDismissableLayerHandle>();
  for (const submenu of submenus) {
    const submenuLayer = own(platform.layers.register({
      id: `${bindingId}-${submenu.id}-layer`,
      element: () => resolve(submenu.content),
      enabled: false,
      dismissOnPointerOutside: true,
      dismissOnFocusOutside: true,
      dismissOnEscape: true,
      onDismiss: () => controller.actions.closeSubmenu(),
    }));
    const submenuContent = resolve(submenu.content);
    const submenuTrigger = resolve(submenu.trigger);
    if (submenuContent) cleanups.push(layer.addBranch(submenuContent));
    if (submenuTrigger) cleanups.push(submenuLayer.addBranch(submenuTrigger));
    submenuLayers.set(submenu.id, submenuLayer);
  }

  const contextMenu = controller.getState().primitive === 'ContextMenu';
  rootPresence = own(createUIFnPresence(scope, { element: content, present: controller.getState().open, initialAnimation: false }));
  // Without a Positioner, positioner() returns Content, which can itself be portaled.
  const portalNode = options.portalNode ?? positioner();
  if (portalNode && !options.portalManagedExternally) {
    portal = own(createUIFnPortal(scope, {
      id: `${bindingId}-portal`, node: portalNode, target: options.portalTarget,
      environment: options.portalEnvironment, disabled: options.portalDisabled,
    }));
  }

  const viewport = contextMenu && options.submenus === undefined && options.getSubmenuContentElement
    ? own(createUIFnContextMenuViewport(scope, {
        content: rootContent,
        getPositioner: positioner,
        getState: controller.getState,
        getItemElement: itemElement,
        getSubmenuContentElement: options.getSubmenuContentElement,
      }))
    : null;

  const rootReference = () => virtualAnchor(controller.getState()) ?? trigger();
  // The composed menu supplies its preference on Content, including when it changes while open.
  const preferredPlacement = (): UIFnPlacement => {
    if (contextMenu) return 'right-start';
    const value = rootContent.dataset.uifnMenuPlacement;
    return value === 'top-start' || value === 'top-end' || value === 'bottom-end' ? value : 'bottom-start';
  };
  let placement = preferredPlacement();
  if (rootReference() && positioner()) {
    rootPositioner = own(createUIFnPositioner(scope, {
      reference: rootReference,
      floating: positioner,
      get placement() { return placement; },
      strategy: contextMenu ? 'fixed' : 'absolute',
      autoUpdate: true,
      collisionPadding: 8,
      onUpdate: viewport ? (result) => viewport.fit(result.middleware.availableHeight) : undefined,
    }));
  }
  for (const submenu of submenus) {
    const reference = resolve(submenu.trigger);
    const floating = resolve(submenu.positioner) ?? resolve(submenu.content);
    if (!reference || !floating) continue;
    // A flyout inside the root scrollport, or one whose root content doubles as the
    // positioner, goes in viewport coordinates so the scrollport cannot clip it.
    const viewportFlyout = contextMenu && (positioner() === rootContent || rootContent.contains(floating));
    submenuPositioners.set(submenu.id, own(createUIFnPositioner(scope, {
      reference,
      floating,
      placement: controller.getState().dir === 'rtl' ? 'left-start' : 'right-start',
      strategy: viewportFlyout ? 'fixed' : undefined,
      boundary: viewportFlyout ? [] : undefined,
      autoUpdate: true,
      collisionPadding: 8,
    })));
  }

  const scrollAttribute = 'data-uifn-context-menu-scroll';
  const flyoutEscapes = (submenu: UIFnSubmenuDomElements) => (
    canUIFnFlyoutLeave(scope, resolve(submenu.positioner) ?? resolve(submenu.content), rootContent)
  );
  // Framework compositions can have flyouts that the binding cannot position.
  const managesContextViewport = contextMenu && rootPositioner !== null && options.submenus !== undefined
    && submenuPositioners.size === submenus.length && submenus.every(flyoutEscapes);
  const previousScrollAttribute = managesContextViewport ? rootContent.getAttribute(scrollAttribute) : null;
  if (managesContextViewport) {
    rootContent.setAttribute(scrollAttribute, '');
    cleanups.push(() => {
      if (previousScrollAttribute === null) rootContent.removeAttribute(scrollAttribute);
      else rootContent.setAttribute(scrollAttribute, previousScrollAttribute);
    });
  }

  const openRootResources = () => {
    releasePopup = mountPopup(scope, trigger(), positioner());
    portal?.refreshContext();
    if (!rootFocus) {
      rootFocus = platform.focusScopes.register({
        id: `${controller.getState().primitive.toLowerCase()}-root-focus`,
        container: content,
        trapped: false,
        loop: true,
        initialFocus: () => controller.getState().activeItem ? itemElement(controller.getState().activeItem as string) : content(),
        returnFocus: true,
        restoreFocus: trigger,
        fallbackFocus: trigger,
      });
    }
    rootPositioner?.start();
  };
  const closeRootResources = () => {
    releasePopup();
    submenuFocus.forEach((focus) => focus.destroy()); submenuFocus.clear();
    submenuPositioners.forEach((value) => value.stop());
    rootPositioner?.stop(); rootFocus?.destroy(); rootFocus = null;
  };
  const syncSubmenu = (submenu: UIFnSubmenuDomElements, active: boolean) => {
    submenuLayers.get(submenu.id)?.update({ enabled: active });
    if (active && !submenuFocus.has(submenu.id)) {
      const focus = platform.focusScopes.register({
        id: `${controller.getState().primitive.toLowerCase()}-${submenu.id}-focus`,
        container: () => resolve(submenu.content), trapped: false, loop: true,
        initialFocus: () => controller.getState().activeItem ? itemElement(controller.getState().activeItem as string) : resolve(submenu.content),
        returnFocus: true, restoreFocus: () => resolve(submenu.trigger), fallbackFocus: content,
      });
      submenuFocus.set(submenu.id, focus); submenuPositioners.get(submenu.id)?.start();
    } else if (!active && submenuFocus.has(submenu.id)) {
      submenuFocus.get(submenu.id)?.destroy(); submenuFocus.delete(submenu.id); submenuPositioners.get(submenu.id)?.stop();
    }
  };
  const sync = () => {
    if (destroyed) return;
    const state = controller.getState();
    const opening = state.open && !open;
    const nextPlacement = preferredPlacement();
    if (placement !== nextPlacement) {
      placement = nextPlacement;
      if (open && state.open) {
        rootPositioner?.stop();
        rootPositioner?.start();
      }
    }
    layer.update({ enabled: state.open });
    rootPresence?.update({ present: state.open });
    if (opening) {
      viewport?.open();
      openRootResources();
    }
    else if (!state.open && open) {
      contextMenuKeyDown = null;
      closeRootResources();
    }
    open = state.open;
    submenus.forEach((submenu) => syncSubmenu(submenu, state.open && state.submenuPath.includes(submenu.id)));
    const activeItem = state.activeItem;
    const keyDown = contextMenuKeyDown?.eventPhase ? contextMenuKeyDown : null;
    if (!state.open || !activeItem) focusedItem = null;
    if (state.open && activeItem) {
      const revealOnOpen = opening && managesContextViewport;
      scope.requestAnimationFrame(() => {
        const current = controller.getState();
        if (destroyed || !current.open || current.activeItem !== activeItem) return;
        const target = itemElement(activeItem);
        if (!target) return;
        const keepFocus = focusedItem === activeItem && focusIsOnMenuControl();
        focusedItem = activeItem;
        if (!keepFocus && scope.getActiveElement() !== target) target.focus({ preventScroll: true });

        if (viewport || (!revealOnOpen && (!keyDown || keyDown !== contextMenuKeyDown))) return;
        const scrollport = content();
        // The binding positions flyouts independently of the root scrollport.
        if (!scrollport || target.closest('[role="menu"]') !== scrollport) return;
        // Reveal the active row without moving the page behind the menu.
        revealUIFnItemInScrollport(scope, scrollport, target);
      });
    }
    viewport?.sync(keyDown !== null);
  };

  if (managesContextViewport || viewport) {
    cleanups.push(scope.on('keydown', (event) => {
        // Capture the dispatch before the content handler changes the active item.
        if (content()?.contains(event.target as Node)) contextMenuKeyDown = event;
      }, { capture: true }));
  }
  cleanups.push(scope.on('pointerout', (raw) => {
    const event = raw as PointerEvent;
    const submenu = submenus.find((entry) => resolve(entry.trigger) === event.target || resolve(entry.trigger)?.contains(event.target as Node));
    if (!submenu || !controller.getState().submenuPath.includes(submenu.id)) return;
    const submenuContent = resolve(submenu.content);
    if (!submenuContent || (event.relatedTarget instanceof Node && submenuContent.contains(event.relatedTarget))) return;
    grace = { id: submenu.id, triangle: graceTriangle({ x: event.clientX, y: event.clientY }, submenuContent.getBoundingClientRect()) };
    cancelGrace();
    cancelGrace = scope.setTimeout(() => { if (grace?.id === submenu.id) controller.actions.closeSubmenu(); grace = null; }, options.pointerGraceDelay ?? 300);
  }));
  cleanups.push(scope.on('pointermove', (raw) => {
    const event = raw as PointerEvent;
    if (contextMenuKeyDown && content()?.contains(event.target as Node)) contextMenuKeyDown = null;
    if (event.pointerType === 'touch' && touchOrigin && Math.hypot(event.clientX - touchOrigin.x, event.clientY - touchOrigin.y) > 10) {
      cancelLongPress(); touchOrigin = null;
    }
    if (!grace) return;
    const submenu = submenuFor(grace.id); const submenuContent = submenu ? resolve(submenu.content) : null;
    if (submenuContent?.contains(event.target as Node)) { cancelGrace(); grace = null; return; }
    if (isUIFnPointInPointerGraceTriangle({ x: event.clientX, y: event.clientY }, grace.triangle)) {
      cancelGrace();
      cancelGrace = () => undefined;
      return;
    }
    cancelGrace();
    cancelGrace = scope.setTimeout(() => { controller.actions.closeSubmenu(); grace = null; }, 40);
  }));
  cleanups.push(scope.on('pointerdown', (raw) => {
    const event = raw as PointerEvent;
    if (controller.getState().primitive !== 'ContextMenu' || event.pointerType !== 'touch' || !trigger()?.contains(event.target as Node)) return;
    cancelLongPress(); touchOrigin = { x: event.clientX, y: event.clientY };
    cancelLongPress = scope.setTimeout(() => {
      controller.actions.openAt(event.clientX, event.clientY, 'touch');
      touchOrigin = null;
    }, options.longPressDelay ?? 700);
  }));
  const cancelTouch = () => { cancelLongPress(); touchOrigin = null; };
  cleanups.push(scope.on('pointerup', cancelTouch));
  cleanups.push(scope.on('pointercancel', cancelTouch));
  cleanups.push(controller.subscribe(() => sync(), { emitInitial: false }));
  cleanups.push(() => {
    destroyed = true;
    cancelLongPress();
    cancelGrace();
    contextMenuKeyDown = null;
    closeRootResources();
  });
  sync();

  return {
    get open() { return open; },
    get destroyed() { return destroyed; },
    get layerIds() { return [layer.id, ...[...submenuLayers.values()].map((entry) => entry.id)]; },
    update: sync,
    destroy() {
      if (!destroyed) dispose();
      submenuPositioners.clear();
      submenuLayers.clear();
    },
  };
}

/** Executes NavigationMenu delay and skip-delay intent using the shared tracked scheduler. */
export function createUIFnNavigationMenuDomBinding(options: UIFnNavigationMenuDomBindingOptions): UIFnNavigationMenuDomBinding {
  const { scope } = options.platform;
  scope.assertAlive('create navigation menu DOM binding');
  let destroyed = false;
  let cancelIntent: () => void = () => undefined;
  const sync = () => {
    if (destroyed) return;
    cancelIntent(); cancelIntent = () => undefined;
    const intent = options.controller.getState().pendingIntent;
    if (!intent) return;
    cancelIntent = scope.setTimeout(() => options.controller.actions.commitIntent(intent.type, intent.value), intent.delay);
  };
  const unsubscribe = options.controller.subscribe(() => sync(), { emitInitial: false });
  sync();
  return {
    get destroyed() { return destroyed; }, update: sync,
    destroy() { if (destroyed) return; destroyed = true; cancelIntent(); unsubscribe(); },
  };
}

/** Shared DOM focus executor for roving-tabindex and aria-activedescendant controllers. */
export function createUIFnRovingFocusDomBinding<TState>(
  options: UIFnRovingFocusDomBindingOptions<TState>,
): UIFnRovingFocusDomBinding {
  const { scope } = options.platform;
  scope.assertAlive('create roving focus DOM binding');
  let destroyed = false;
  let cancelFrame: () => void = () => undefined;
  let initialized = false;
  const sync = (meta?: Readonly<UIFnChangeMeta<any, TState>>) => {
    if (destroyed) return;
    const firstSync = !initialized;
    initialized = true;
    const focusRequested = firstSync
      ? options.focusInitial !== false
      : meta?.inputModality === 'keyboard' || meta?.inputModality === 'virtual';
    // Controlled/programmatic value synchronization must never steal focus.
    // Pointer and touch interactions already receive native browser focus;
    // only keyboard/virtual navigation needs an imperative transfer.
    if (!focusRequested) return;
    cancelFrame();
    const key = options.getActiveKey(options.controller.getState());
    if (!key) return;
    cancelFrame = scope.requestAnimationFrame(() => {
      const element = options.getElement(key);
      if (element?.isConnected && scope.getActiveElement() !== element) element.focus({ preventScroll: true });
    });
  };
  const unsubscribe = options.controller.subscribe((_state, meta) => sync(meta), { emitInitial: false });
  sync();
  return {
    get destroyed() { return destroyed; }, update: sync,
    destroy() { if (destroyed) return; destroyed = true; cancelFrame(); unsubscribe(); },
  };
}
