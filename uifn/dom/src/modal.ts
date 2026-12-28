import { createUIFnError } from '@uifn/core/errors';
import type { UIFnDomRoot, UIFnDomScope } from './scope';

export interface UIFnModalOptions {
  readonly id?: string;
  readonly content: HTMLElement | (() => HTMLElement | null);
  readonly branches?: readonly Element[];
  readonly isolate?: boolean;
  readonly disableOutsidePointerEvents?: boolean;
  readonly lockScroll?: boolean;
  readonly scrollTarget?: HTMLElement;
  readonly allowPinchZoom?: boolean;
}

export interface UIFnModalHandle {
  readonly id: string;
  readonly topmost: boolean;
  addBranch(element: Element): () => void;
  update(options: Partial<Omit<UIFnModalOptions, 'id'>>): void;
  destroy(): void;
}

export interface UIFnModalManager {
  readonly size: number;
  readonly topModalId: string | null;
  acquire(options: UIFnModalOptions): UIFnModalHandle;
  destroy(): void;
}

interface ModalRecord {
  readonly id: string;
  options: UIFnModalOptions;
  readonly branches: Set<Element>;
  readonly releaseResource: () => void;
  destroyed: boolean;
}

interface IsolationSnapshot {
  readonly ariaHidden: string | null;
  readonly inertAttribute: string | null;
  readonly inert: boolean;
  readonly pointerEvents: string;
  readonly pointerPriority: string;
}

interface ScrollSnapshot {
  readonly target: HTMLElement;
  readonly overflow: string;
  readonly paddingRight: string;
  readonly position: string;
  readonly top: string;
  readonly left: string;
  readonly right: string;
  readonly width: string;
  readonly touchAction: string;
  readonly scrollbarGutter: string;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly restoreScrollPosition: boolean;
  readonly releaseTouch: () => void;
  readonly releaseViewport: () => void;
}

function once(callback: () => void): () => void {
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    callback();
  };
}

function resolveContent(record: ModalRecord): HTMLElement | null {
  return typeof record.options.content === 'function'
    ? record.options.content()
    : record.options.content;
}

function isolationContainer(root: UIFnDomRoot, document: Document): ParentNode & Node {
  if (root.nodeType === 9) return (document.body ?? document.documentElement) as ParentNode & Node;
  return root as ParentNode & Node;
}

function parent(node: Node): ParentNode | null {
  return node.parentNode ?? (node.nodeType === 11 && 'host' in node ? (node as ShadowRoot).host : null);
}

// Walk only the paths to the protected surfaces. Where paths meet, neither path
// is background. A branch inside the dialog must not isolate its other controls.
function background(container: ParentNode, surfaces: readonly Element[]): Set<Element> {
  const protectedNodes = new Set<Node>(surfaces);
  if (protectedNodes.has(container)) return new Set();
  const parents = new Set<ParentNode>([container]);
  for (const surface of surfaces) {
    const ancestors: ParentNode[] = [];
    let node = parent(surface);
    while (node && !protectedNodes.has(node) && !parents.has(node)) {
      ancestors.push(node);
      node = parent(node);
    }
    if (node && parents.has(node)) ancestors.forEach((ancestor) => parents.add(ancestor));
  }
  const result = new Set<Element>();
  for (const node of parents) {
    for (const child of node.children) if (!protectedNodes.has(child) && !parents.has(child)) result.add(child);
  }
  return result;
}

// A popup may bind before its dialog, or stay mounted while another dialog
// takes over. Follow its actual trigger (including a trigger in another popup)
// each time the set of open surfaces changes.
interface PopupState {
  readonly triggers: Map<Element, Element>;
  readonly listeners: Set<() => void>;
}

const popupStates = new WeakMap<UIFnDomScope, PopupState>();

function popupState(scope: UIFnDomScope): PopupState {
  let state = popupStates.get(scope);
  if (!state) {
    state = { triggers: new Map(), listeners: new Set() };
    popupStates.set(scope, state);
  }
  return state;
}

function ownedPopups(scope: UIFnDomScope, surfaces: readonly Element[]): Element[] {
  const { triggers } = popupState(scope);
  const owned: Element[] = [];
  for (const [element, trigger] of triggers) {
    const seen = new Set<Node>();
    for (let node: Node | null = trigger; node && !seen.has(node); node = triggers.get(node as Element) ?? parent(node)) {
      if (surfaces.includes(node as Element)) {
        owned.push(element);
        break;
      }
      seen.add(node);
    }
  }
  return owned;
}

// Internal to the DOM bindings. Only named exports are part of @uifn/dom.
export default {
  mount(scope: UIFnDomScope, trigger: Element | null, element: Element | null): () => void {
    if (!trigger || !element) return () => undefined;
    const { triggers, listeners } = popupState(scope);
    triggers.set(element, trigger);
    const notify = () => listeners.forEach((sync) => sync());
    notify();
    // A detached host has no path back to the app until the app inserts it.
    let disconnect: (() => void) | undefined;
    if (element.isConnected === false) {
      disconnect = scope.observeMutation(element.ownerDocument, () => {
        if (!element.isConnected) return;
        disconnect?.();
        notify();
      }, { childList: true, subtree: true }, true);
    }
    return once(() => {
      disconnect?.();
      triggers.delete(element);
      notify();
    });
  },
  watch(scope: UIFnDomScope, content: Element, add: (branch: Element) => () => void): () => void {
    const releases = new Map<Element, () => void>();
    const { listeners } = popupState(scope);
    const sync = () => {
      const branches = ownedPopups(scope, [content]);
      for (const [element, release] of releases) {
        if (branches.includes(element)) continue;
        release();
        releases.delete(element);
      }
      for (const element of branches) if (!releases.has(element)) releases.set(element, add(element));
    };
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
      releases.forEach((release) => release());
    };
  },
};

function isIOS(window: Window): boolean {
  const navigator = window.navigator;
  return /iP(?:ad|hone|od)/.test(navigator.platform)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isElement(value: unknown): value is Element {
  return !!value && typeof value === 'object' && (value as Node).nodeType === 1;
}

function touchCanScroll(event: TouchEvent, protectedElements: readonly Element[]): boolean {
  const path = event.composedPath();
  const boundary = Math.max(-1, ...protectedElements.map((surface) => path.indexOf(surface)));
  for (const target of path.slice(0, boundary + 1)) {
    if (!isElement(target)) continue;
    const element = target as HTMLElement;
    const style = element.ownerDocument.defaultView?.getComputedStyle(element);
    const overflowY = style?.overflowY ?? '';
    const overflowX = style?.overflowX ?? '';
    if (
      ((/auto|scroll/.test(overflowY) && element.scrollHeight > element.clientHeight)
        || (/auto|scroll/.test(overflowX) && element.scrollWidth > element.clientWidth))
    ) return true;
  }
  return false;
}

export function createUIFnModalManager(scope: UIFnDomScope): UIFnModalManager {
  scope.assertAlive('create modal manager');
  const records: ModalRecord[] = [];
  const isolation = new Map<Element, IsolationSnapshot>();
  let scrollSnapshot: ScrollSnapshot | null = null;
  let sequence = 0;
  let destroyed = false;

  const assertManagerAlive = (operation: string, record?: ModalRecord) => {
    scope.assertAlive(operation);
    if (!destroyed && !record?.destroyed) return;
    throw createUIFnError({
      code: 'UIFN_DOM_SERVICE_DESTROYED',
      package: '@uifn/dom',
      component: 'ModalManager',
      message: `Cannot ${operation} after the modal service is destroyed.`,
    });
  };

  const top = () => {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (!record.destroyed) return record;
    }
    return null;
  };

  const activeProtected = (record: ModalRecord): Element[] => {
    const content = resolveContent(record);
    const surfaces = [content, ...record.branches].filter((element): element is Element => !!element);
    return [...surfaces, ...ownedPopups(scope, surfaces)];
  };

  const restoreIsolationElement = (element: Element, snapshot: IsolationSnapshot) => {
    if (snapshot.ariaHidden === null) element.removeAttribute('aria-hidden');
    else element.setAttribute('aria-hidden', snapshot.ariaHidden);
    (element as HTMLElement & { inert: boolean }).inert = snapshot.inert;
    if (snapshot.inertAttribute === null) element.removeAttribute('inert');
    else element.setAttribute('inert', snapshot.inertAttribute);
    (element as HTMLElement).style.setProperty('pointer-events', snapshot.pointerEvents, snapshot.pointerPriority);
  };

  const restoreIsolation = () => {
    for (const [element, snapshot] of isolation) restoreIsolationElement(element, snapshot);
    isolation.clear();
  };

  const applyIsolation = (record: ModalRecord) => {
    restoreIsolation();
    if (record.options.isolate === false) return;
    const protectedElements = activeProtected(record);
    const container = isolationContainer(scope.root, scope.document);
    for (const child of background(container, protectedElements)) {
      const html = child as HTMLElement;
      isolation.set(child, {
        ariaHidden: child.getAttribute('aria-hidden'),
        inertAttribute: child.getAttribute('inert'),
        inert: (html as HTMLElement & { inert: boolean }).inert ?? false,
        pointerEvents: html.style.pointerEvents,
        pointerPriority: html.style.getPropertyPriority('pointer-events'),
      });
      child.setAttribute('aria-hidden', 'true');
      (html as HTMLElement & { inert: boolean }).inert = true;
      if (record.options.disableOutsidePointerEvents !== false) html.style.pointerEvents = 'none';
    }
  };

  const unlockScroll = () => {
    const snapshot = scrollSnapshot;
    if (!snapshot) return;
    snapshot.releaseTouch();
    snapshot.releaseViewport();
    Object.assign(snapshot.target.style, {
      overflow: snapshot.overflow,
      paddingRight: snapshot.paddingRight,
      position: snapshot.position,
      top: snapshot.top,
      left: snapshot.left,
      right: snapshot.right,
      width: snapshot.width,
      touchAction: snapshot.touchAction,
      scrollbarGutter: snapshot.scrollbarGutter,
    });
    scrollSnapshot = null;
    if (snapshot.restoreScrollPosition) {
      scope.window.scrollTo(snapshot.scrollX, snapshot.scrollY);
    }
  };

  const lockScroll = (record: ModalRecord) => {
    if (scrollSnapshot || record.options.lockScroll === false) return;
    const target = record.options.scrollTarget ?? scope.document.body;
    const style = target.style;
    const scrollX = scope.window.scrollX;
    const scrollY = scope.window.scrollY;
    const scrollbarWidth = Math.max(0, scope.window.innerWidth - scope.document.documentElement.clientWidth);
    const previousPadding = Number.parseFloat(scope.window.getComputedStyle(target).paddingRight) || 0;
    let releaseTouch: () => void = () => undefined;
    let releaseViewport: () => void = () => undefined;
    const iosScrollLock = isIOS(scope.window);
    const snapshot: ScrollSnapshot = {
      target,
      overflow: style.overflow,
      paddingRight: style.paddingRight,
      position: style.position,
      top: style.top,
      left: style.left,
      right: style.right,
      width: style.width,
      touchAction: style.touchAction,
      scrollbarGutter: style.scrollbarGutter,
      scrollX,
      scrollY,
      restoreScrollPosition: iosScrollLock,
      get releaseTouch() {
        return releaseTouch;
      },
      get releaseViewport() {
        return releaseViewport;
      },
    };
    scrollSnapshot = snapshot;
    style.overflow = 'hidden';
    if (scrollbarWidth > 0) style.paddingRight = `${previousPadding + scrollbarWidth}px`;
    style.scrollbarGutter = 'stable';
    if (iosScrollLock) {
      style.position = 'fixed';
      style.top = `${-scrollY}px`;
      style.left = `${-scrollX}px`;
      style.right = '0';
      style.width = '100%';
      if (!record.options.allowPinchZoom) style.touchAction = 'none';
      const onTouchMove = (event: TouchEvent) => {
        const current = top();
        if (!current) return;
        if (current.options.allowPinchZoom && event.touches.length > 1) return;
        if (!touchCanScroll(event, activeProtected(current))) event.preventDefault();
      };
      scope.document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      releaseTouch = scope.track('listener', () => {
        scope.document.removeEventListener('touchmove', onTouchMove, true);
      }, 'modal-ios-touchmove');
      const viewport = scope.window.visualViewport;
      if (viewport) {
        const syncViewport = () => {
          if (!scrollSnapshot) return;
          target.style.top = `${-(scrollSnapshot.scrollY - viewport.offsetTop)}px`;
          target.style.left = `${-(scrollSnapshot.scrollX - viewport.offsetLeft)}px`;
        };
        viewport.addEventListener('resize', syncViewport);
        viewport.addEventListener('scroll', syncViewport);
        releaseViewport = scope.track('listener', () => {
          viewport.removeEventListener('resize', syncViewport);
          viewport.removeEventListener('scroll', syncViewport);
        }, 'modal-visual-viewport');
      }
    }
  };

  const recompute = () => {
    const record = top();
    if (!record) {
      restoreIsolation();
      unlockScroll();
      return;
    }
    applyIsolation(record);
    const anyScrollLock = [...records].some((entry) => !entry.destroyed && entry.options.lockScroll !== false);
    if (anyScrollLock) lockScroll(record);
    else unlockScroll();
    scope.environment.trace({
      kind: 'dom-modal',
      operation: 'recompute',
      timestamp: scope.environment.now(),
      details: { modalId: record.id, depth: records.length, isolated: isolation.size },
    });
  };

  return {
    get size() {
      return records.filter((record) => !record.destroyed).length;
    },
    get topModalId() {
      return top()?.id ?? null;
    },
    acquire(options) {
      assertManagerAlive('acquire modal');
      sequence += 1;
      const id = options.id ?? `modal-${sequence}`;
      const record: ModalRecord = {
        id,
        options,
        branches: new Set(options.branches ?? []),
        releaseResource: scope.track('modalLock', () => undefined, id),
        destroyed: false,
      };
      popupState(scope).listeners.add(recompute);
      records.push(record);
      recompute();
      return {
        id,
        get topmost() {
          return top() === record;
        },
        addBranch(element) {
          assertManagerAlive('add modal branch', record);
          record.branches.add(element);
          recompute();
          return once(() => {
            record.branches.delete(element);
            recompute();
          });
        },
        update(next) {
          assertManagerAlive('update modal', record);
          record.options = { ...record.options, ...next };
          recompute();
        },
        destroy() {
          if (record.destroyed) return;
          record.destroyed = true;
          record.branches.clear();
          const index = records.indexOf(record);
          if (index >= 0) records.splice(index, 1);
          if (!records.length) popupState(scope).listeners.delete(recompute);
          record.releaseResource();
          recompute();
        },
      };
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const record of records) {
        record.destroyed = true;
        record.releaseResource();
      }
      popupState(scope).listeners.delete(recompute);
      records.length = 0;
      restoreIsolation();
      unlockScroll();
    },
  };
}
