import { once } from './once';
import type { UIFnDomScope } from './scope';

export function composedParent(node: Node): ParentNode | null {
  return node.parentNode ?? (node.nodeType === 11 && 'host' in node ? (node as ShadowRoot).host : null);
}

// A popup may bind before its dialog, or stay mounted while another dialog
// takes over. Follow its actual trigger (including a trigger in another popup)
// each time the set of open surfaces changes.
interface PopupState {
  readonly triggers: Map<Element, Element>;
  readonly listeners: Set<() => void>;
}

const popupStates = new WeakMap<UIFnDomScope, PopupState>();

export function popupState(scope: UIFnDomScope): PopupState {
  let state = popupStates.get(scope);
  if (!state) {
    state = { triggers: new Map(), listeners: new Set() };
    popupStates.set(scope, state);
  }
  return state;
}

export function ownedPopups(scope: UIFnDomScope, surfaces: readonly Element[]): Element[] {
  const { triggers } = popupState(scope);
  const owned: Element[] = [];
  for (const [element, trigger] of triggers) {
    const seen = new Set<Node>();
    for (let node: Node | null = trigger; node && !seen.has(node); node = triggers.get(node as Element) ?? composedParent(node)) {
      if (surfaces.includes(node as Element)) {
        owned.push(element);
        break;
      }
      seen.add(node);
    }
  }
  return owned;
}

export function mountPopup(scope: UIFnDomScope, trigger: Element | null, element: Element | null): () => void {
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
}

export function watchOwnedPopups(scope: UIFnDomScope, content: Element, add: (branch: Element) => () => void): () => void {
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
}
