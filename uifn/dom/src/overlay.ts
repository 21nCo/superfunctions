import {
  assertUIFnOverlayAccessibleName,
  type UIFnOverlayBaseActions,
  type UIFnOverlayBaseState,
  type UIFnOverlayPlacement,
} from '@uifn/core/primitives/overlay';
import type { UIFnController } from '@uifn/core/controller';
import type { UIFnPartProps } from '@uifn/core/parts';
import { modalFactories } from './adapter-platform';
import type { UIFnFocusScopeHandle } from './focus-scope';
import type { UIFnDismissableLayerHandle } from './layers';
import { createUIFnModalManager, type UIFnModalHandle } from './modal';
import { mountPopup, watchOwnedPopups } from './popup-ownership';
import type { UIFnDomPlatform } from './platform';
import { createUIFnDeferredPortal, type UIFnPortalEnvironment, type UIFnPortalHandle, type UIFnPortalTarget } from './portal';
import { createUIFnPositioner, type UIFnPositioner, type UIFnVirtualAnchor } from './positioning';
import { createUIFnPresence, type UIFnPresence, type UIFnPresenceState } from './presence';

export interface UIFnOverlayBindableController<TState extends UIFnOverlayBaseState = UIFnOverlayBaseState>
  extends Pick<UIFnController<TState, UIFnOverlayBaseActions, object, object>,
  'state' | 'actions' | 'getState' | 'subscribe'> {}

export interface UIFnOverlayDomBindingOptions<TState extends UIFnOverlayBaseState = UIFnOverlayBaseState> {
  readonly platform: UIFnDomPlatform;
  readonly controller: UIFnOverlayBindableController<TState>;
  readonly content: HTMLElement | (() => HTMLElement | null);
  readonly trigger?: HTMLElement | (() => HTMLElement | null) | null;
  readonly positioner?: HTMLElement | (() => HTMLElement | null) | null;
  readonly reference?: Element | UIFnVirtualAnchor | (() => Element | UIFnVirtualAnchor | null) | null;
  readonly arrow?: HTMLElement | (() => HTMLElement | null) | null;
  readonly portalNode?: Node | null;
  readonly portalTarget?: UIFnPortalTarget;
  /** The environment whose default container applies; the platform scope's when it sets none. */
  readonly portalEnvironment?: UIFnPortalEnvironment;
  readonly portalDisabled?: boolean;
  /** The framework renderer owns DOM placement; DOM services still own layers, focus, presence, and positioning. */
  readonly portalManagedExternally?: boolean;
  readonly portalReady?: () => boolean;
  readonly parent?: UIFnOverlayDomBinding | null;
  readonly branches?: readonly Element[];
  readonly initialFocus?: HTMLElement | (() => HTMLElement | null) | null;
  readonly fallbackFocus?: HTMLElement | (() => HTMLElement | null) | null;
  readonly forceMount?: boolean;
  /** Used only when the controller state has no `sideOffset` (dialogs); Popover, HoverCard and Tooltip state wins. */
  readonly sideOffset?: number;
  /** Used only when the controller state has no `alignOffset`. */
  readonly alignOffset?: number;
  /** Used only when the controller state has no `collisionPadding`. */
  readonly collisionPadding?: number;
  readonly strategy?: 'absolute' | 'fixed';
  readonly validateAccessibleName?: boolean;
  readonly onPresenceChange?: (state: UIFnPresenceState) => void;
  readonly onPosition?: (position: { x: number; y: number; placement: UIFnOverlayPlacement }) => void;
}

export interface UIFnOverlayDomBinding {
  readonly open: boolean;
  readonly destroyed: boolean;
  readonly layerId: string;
  readonly presenceState: UIFnPresenceState;
  addBranch(element: Element): () => void;
  update(): void;
  destroy(): void;
}

function resolve<T>(value: T | (() => T | null) | null | undefined): T | null {
  return typeof value === 'function' ? (value as () => T | null)() : value ?? null;
}

function partTarget(
  state: UIFnOverlayBaseState,
  content: HTMLElement,
  configured: HTMLElement | (() => HTMLElement | null) | null | undefined,
): HTMLElement | null {
  const explicit = resolve(configured);
  if (explicit) return explicit;
  const tree = content.getRootNode();
  const root = 'getElementById' in tree ? tree as Document | ShadowRoot : content.ownerDocument;
  if (state.initialFocusId) {
    const byId = root.getElementById(state.initialFocusId);
    if (byId instanceof HTMLElement) return byId;
  }
  if (state.policy.initialFocus === 'cancel') {
    return root.getElementById(state.ids.cancelId) as HTMLElement | null;
  }
  if (state.policy.initialFocus === 'next') {
    return content.querySelector<HTMLElement>('[data-uifn-part="next"]')
      ?? root.getElementById(`${state.ids.contentId}-next`) as HTMLElement | null;
  }
  if (state.policy.initialFocus === 'content') return content;
  return null;
}

type PositionOffsetKey = 'sideOffset' | 'alignOffset' | 'collisionPadding';

/** The controller state is the single source; the option covers controllers without the field. */
function readOffset(state: object, key: PositionOffsetKey, fallback: number | undefined): number | undefined {
  const value = (state as Partial<Record<PositionOffsetKey, unknown>>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function elementNode(value: Node | null | undefined): Element | null {
  return value?.nodeType === 1 ? value as Element : null;
}

function accessibleNameEvidence(content: HTMLElement) {
  const root = content.getRootNode();
  const queryRoot = root as Node & { querySelectorAll?: (selector: string) => NodeListOf<Element> };
  const labelledText = (content.getAttribute('aria-labelledby')?.trim().split(/\s+/).filter(Boolean) ?? [])
    .map((id) => {
      if (root.nodeType === 9) {
        return (root as Document).getElementById(id)?.textContent ?? '';
      }
      if (typeof queryRoot.querySelectorAll !== 'function') return '';
      return [...queryRoot.querySelectorAll('[id]')]
        .find((element) => element.id === id)?.textContent ?? '';
    });
  return {
    ariaLabel: content.getAttribute('aria-label'),
    labelledText,
    contentText: content.textContent,
  };
}

/**
 * Executes a core overlay policy exclusively through the shared DOM platform.
 * Framework adapters render parts and refs; this service owns all browser work.
 */
export function createUIFnOverlayDomBinding<TState extends UIFnOverlayBaseState>(
  options: UIFnOverlayDomBindingOptions<TState>,
): UIFnOverlayDomBinding {
  const { platform, controller, parent } = options;
  const { scope } = platform;
  scope.assertAlive('create overlay DOM binding');
  let destroyed = false;
  let open = false;
  let focusScope: UIFnFocusScopeHandle | null = null;
  let modal: UIFnModalHandle | null = null;
  let portal: UIFnPortalHandle | null = null;
  let portalNode: Node | null = null;
  let positioner: UIFnPositioner | null = null;
  let presence: UIFnPresence | null = null;
  let cancelDelay: () => void = () => undefined;
  let releasePopups: () => void = () => undefined;
  let releaseParentBranch: () => void = () => undefined;
  const branchSet = new Set<Element>(options.branches ?? []);
  const dynamicBranchReleases = new Map<Element, Array<() => void>>();

  const content = () => resolve(options.content);
  const trigger = () => resolve(options.trigger);
  const floating = () => resolve(options.positioner) ?? content();
  const state = () => controller.getState();
  const policy = state().policy;
  const positionOffsets = () => {
    const current = state();
    return {
      sideOffset: readOffset(current, 'sideOffset', options.sideOffset),
      alignOffset: readOffset(current, 'alignOffset', options.alignOffset),
      collisionPadding: readOffset(current, 'collisionPadding', options.collisionPadding),
    };
  };
  // First read before any resource is acquired, so a throwing controller leaks nothing.
  let appliedOffsets = positionOffsets();

  const layer: UIFnDismissableLayerHandle = platform.layers.register({
    id: `${state().ids.rootId}-layer`,
    element: content,
    enabled: false,
    dismissOnPointerOutside: false,
    dismissOnFocusOutside: false,
    dismissOnEscape: false,
    onPointerDownOutside(event) {
      const current = state();
      if (current.policy.preventOutsideInteraction || !current.closeOnInteractOutside) event.preventDefault();
    },
    onFocusOutside(event) {
      const current = state();
      if (current.policy.preventOutsideInteraction || !current.closeOnInteractOutside) event.preventDefault();
    },
    onDismiss(reason) {
      if (reason === 'escape') controller.actions.onEscapeKeyDown();
      else controller.actions.onOutsideInteraction(reason === 'focus-outside' ? 'focus' : 'pointer');
    },
  });

  const addBranch = (element: Element): (() => void) => {
    if (destroyed || branchSet.has(element)) return () => undefined;
    branchSet.add(element);
    const releases = [layer.addBranch(element)];
    if (element instanceof HTMLElement) releases.push(focusScope?.addBranch(element) ?? (() => undefined));
    releases.push(modal?.addBranch(element) ?? (() => undefined));
    dynamicBranchReleases.set(element, releases);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      dynamicBranchReleases.get(element)?.forEach((release) => release());
      dynamicBranchReleases.delete(element);
      branchSet.delete(element);
    };
  };

  try {
    for (const branch of branchSet) layer.addBranch(branch);
    const triggerElement = trigger();
    if (triggerElement) layer.addBranch(triggerElement);

    portalNode = options.portalNode ?? floating();
    if (portalNode && policy.portal && !options.portalManagedExternally) {
      portal = createUIFnDeferredPortal(scope, {
        id: state().ids.portalId,
        node: portalNode,
        target: options.portalTarget,
        environment: options.portalEnvironment,
        disabled: options.portalDisabled,
        registerBranch: parent ? (element) => parent.addBranch(element) : undefined,
      });
    } else if (parent) {
      const branch = elementNode(portalNode) ?? content();
      if (branch) releaseParentBranch = parent.addBranch(branch);
    }

    const contentElement = content();
    if (!contentElement) throw new TypeError('Overlay DOM binding requires a content element.');
    presence = createUIFnPresence(scope, {
      element: content,
      present: state().open,
      forceMount: options.forceMount ?? state().forceMount,
      initialAnimation: false,
      onStateChange(next) {
        controller.actions.setPresencePhase(
          next === 'entering' ? 'opening'
            : next === 'entered' ? 'open'
              : next === 'exiting' ? 'closing'
                : 'closed',
        );
        options.onPresenceChange?.(next);
      },
    });

    const reference = options.reference ?? trigger();
    if (policy.position !== 'none' && reference && floating()) {
      positioner = createUIFnPositioner(scope, {
        reference,
        floating,
        arrow: options.arrow,
        placement: state().placement,
        strategy: options.strategy,
        // Getters: the positioner reads its options on every computation, so a later change needs only a recompute.
        get sideOffset() { return positionOffsets().sideOffset; },
        get alignOffset() { return positionOffsets().alignOffset; },
        get collisionPadding() { return positionOffsets().collisionPadding; },
        autoUpdate: true,
        onUpdate(result) {
          options.onPosition?.({ x: result.x, y: result.y, placement: result.placement });
        },
      });
    }
  } catch (error) {
    releaseParentBranch();
    positioner?.destroy();
    presence?.destroy();
    portal?.destroy();
    layer.destroy();
    throw error;
  }

  const openResources = () => {
    const current = state();
    portal?.refreshContext();
    const node = content();
    if (!node) return;
    if (options.validateAccessibleName !== false) {
      assertUIFnOverlayAccessibleName(current.policy, accessibleNameEvidence(node));
    }
    if (!current.modal && !parent) {
      releasePopups = mountPopup(scope, trigger(), elementNode(portalNode) ?? node);
    }
    if (!focusScope && (current.trapFocus || current.policy.restoreFocus || current.policy.initialFocus !== 'none')) {
      focusScope = platform.focusScopes.register({
        id: `${current.ids.rootId}-focus`,
        container: node,
        trapped: current.trapFocus,
        loop: current.trapFocus && current.policy.loopFocus,
        initialFocus: partTarget(current, node, options.initialFocus),
        returnFocus: current.policy.restoreFocus,
        restoreFocus: trigger,
        fallbackFocus: options.fallbackFocus ?? trigger,
        branches: [...branchSet].filter((branch): branch is HTMLElement => branch instanceof HTMLElement),
        // Framework renderers commit `hidden`, presence, and portal changes
        // after the controller notification that opens the overlay. Deferring
        // one task lets those DOM mutations settle before tabbable discovery.
        deferInitialFocus: true,
      });
    }
    if (!modal && current.modal) {
      const wrapper = elementNode(portalNode);
      modalFactories.set(platform, createUIFnModalManager);
      modal = platform.modals.acquire({
        id: `${current.ids.rootId}-modal`,
        // The backdrop and positioner are part of the modal too.
        content: wrapper?.contains(node) ? wrapper as HTMLElement : node,
        branches: [...branchSet],
        isolate: current.policy.isolateBackground,
        disableOutsidePointerEvents: current.policy.preventOutsideInteraction || current.modal,
        lockScroll: current.scrollLock,
      });
      releasePopups = watchOwnedPopups(scope, node, (element) => {
        const releaseLayer = layer.addBranch(element);
        const releaseFocus = focusScope?.addBranch(element as HTMLElement);
        return () => { releaseLayer(); releaseFocus?.(); };
      });
    }
    positioner?.start();
  };

  const closeResources = () => {
    positioner?.stop();
    releasePopups();
    releasePopups = () => undefined;
    modal?.destroy();
    modal = null;
    focusScope?.destroy();
    focusScope = null;
  };

  const schedulePending = () => {
    cancelDelay();
    cancelDelay = () => undefined;
    const current = state();
    const delay = current.pendingOpenMs ?? current.pendingCloseMs;
    if (delay === null) return;
    cancelDelay = scope.setTimeout(() => controller.actions.advanceTime(delay), delay);
  };

  const sync = () => {
    if (destroyed || options.portalReady?.() === false) return;
    if (portal && !portal.mounted && !options.portalDisabled && typeof options.portalTarget === 'function') {
      try {
        portal.update({});
      } catch (error) {
        destroy();
        throw error;
      }
      if (!portal.mounted) {
        schedulePending();
        return;
      }
    }
    const current = state();
    layer.update({
      enabled: current.open,
      dismissOnPointerOutside: current.policy.closeOnPointerOutside && current.closeOnInteractOutside,
      dismissOnFocusOutside: current.policy.closeOnFocusOutside && current.closeOnInteractOutside,
      dismissOnEscape: current.closeOnEscape,
    });
    presence?.update({ present: current.open, forceMount: options.forceMount ?? current.forceMount });
    const offsets = positionOffsets();
    const offsetsChanged = offsets.sideOffset !== appliedOffsets.sideOffset
      || offsets.alignOffset !== appliedOffsets.alignOffset
      || offsets.collisionPadding !== appliedOffsets.collisionPadding;
    appliedOffsets = offsets;
    if (current.open && !open) openResources();
    else if (!current.open && open) closeResources();
    else if (offsetsChanged && current.open && positioner?.running) {
      void positioner.update().catch((error) => scope.environment.error(error));
    }
    open = current.open;
    schedulePending();
  };

  const unsubscribe = controller.subscribe(() => sync(), { emitInitial: false });
  try {
    sync();
  } catch (error) {
    destroy();
    throw error;
  }

  return {
    get open() { return open; },
    get destroyed() { return destroyed; },
    layerId: layer.id,
    get presenceState() { return presence?.state ?? 'unmounted'; },
    addBranch,
    update: sync,
    destroy,
  };

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    cancelDelay();
    unsubscribe();
    dynamicBranchReleases.forEach((releases) => releases.forEach((release) => release()));
    dynamicBranchReleases.clear();
    releaseParentBranch();
    closeResources();
    positioner?.destroy();
    presence?.destroy();
    portal?.destroy();
    layer.destroy();
    branchSet.clear();
    scope.environment.trace({
      kind: 'dom-overlay',
      operation: 'destroy',
      timestamp: scope.environment.now(),
      details: { primitive: policy.primitive, layerId: layer.id },
    });
  }
}

export function applyUIFnPartProps(element: HTMLElement, props: UIFnPartProps): () => void {
  const releases: Array<() => void> = [];
  const setAttribute = (name: string, value: string) => {
    const previous = element.getAttribute(name);
    element.setAttribute(name, value);
    releases.push(() => previous === null ? element.removeAttribute(name) : element.setAttribute(name, previous));
  };
  if (props.id) setAttribute('id', props.id);
  if (props.role) setAttribute('role', props.role);
  if (props.tabIndex !== undefined) setAttribute('tabindex', String(props.tabIndex));
  if (props.hidden !== undefined) {
    const previous = element.hidden;
    element.hidden = props.hidden;
    releases.push(() => { element.hidden = previous; });
  }
  if (props.disabled !== undefined && 'disabled' in element) {
    const target = element as HTMLButtonElement;
    const previous = target.disabled;
    target.disabled = props.disabled;
    releases.push(() => { target.disabled = previous; });
  }
  for (const [name, value] of Object.entries(props.aria ?? {})) {
    if (value !== undefined && value !== null) setAttribute(`aria-${name}`, String(value));
  }
  for (const [name, value] of Object.entries(props.data ?? {})) {
    if (value !== undefined && value !== null) setAttribute(`data-${name}`, String(value));
  }
  for (const [name, value] of Object.entries(props.attributes ?? {})) {
    if (value !== undefined && value !== null) setAttribute(name, String(value));
  }
  for (const [name, handler] of Object.entries(props.on ?? {})) {
    if (!handler) continue;
    const eventName = name.toLowerCase();
    const listener = (event: Event) => handler(event as any);
    element.addEventListener(eventName, listener);
    releases.push(() => element.removeEventListener(eventName, listener));
  }
  return () => [...releases].reverse().forEach((release) => release());
}
