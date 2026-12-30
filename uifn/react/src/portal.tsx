import {
  resolveUIFnPortalTarget,
  UIFN_PORTAL_CONTAINER_CAPABILITY,
  type UIFnPortalEnvironment,
  type UIFnPortalTarget,
} from '@uifn/dom';
import React from 'react';
import ReactDOM from 'react-dom';

export interface PortalProps {
  children?: React.ReactNode;
  /**
   * An element or shadow root, a selector, or a function called when the portal mounts. The portal renders nothing while
   * the function returns null, and calls it again after the next render.
   */
  container?: UIFnPortalTarget | null;
  /**
   * The environment whose `portalContainer` capability is the default container. The portal moves when that default
   * changes, so keep a function given there stable between renders.
   */
  environment?: UIFnPortalEnvironment;
  /** The document that selectors and the default body belong to; the page's when absent. */
  ownerDocument?: Document | null;
}

type MountNode = Element | ShadowRoot | null;
type RequestedTarget = UIFnPortalTarget | null | undefined;

interface ResolvedTarget {
  readonly container: RequestedTarget;
  readonly fallback: RequestedTarget;
  readonly ownerDocument: Document | null;
  readonly node: MountNode;
  /** Whether the node was ever in the document. One that never was may still be attached by the app. */
  connected: boolean;
}

/** An inline `container` function is new on every render, so two functions count as the same request. */
function sameContainer(left: RequestedTarget, right: RequestedTarget): boolean {
  return left === right || (typeof left === 'function' && typeof right === 'function');
}

interface PortalHostProps extends PortalProps {
  /** How a compound's parts look up a container, which includes the default of the shared DOM scope. */
  readonly resolveTarget?: (ownerDocument: Document, container: RequestedTarget, environment?: UIFnPortalEnvironment) => MountNode;
}

/** `Portal` with the lookup that compounds replace. */
export function PortalHost({
  children,
  container,
  environment,
  ownerDocument: givenDocument,
  resolveTarget = resolveUIFnPortalTarget,
}: PortalHostProps): React.ReactPortal | null {
  const [portalReady, setPortalReady] = React.useState(false);
  const containerNode = container && typeof container === 'object' ? container : null;
  const ownerDocument = containerNode?.ownerDocument
    ?? givenDocument
    ?? (typeof document === 'undefined' ? null : document);
  const [resolvedNode, setResolvedNode] = React.useState<MountNode>(null);
  const resolved = React.useRef<ResolvedTarget | null>(null);
  // Resolved after the commit, so selectors and refs reach elements that the same render created.
  React.useEffect(() => {
    if (containerNode) return;
    // A container function never falls back to the environment's default.
    const fallback = typeof container === 'function'
      ? undefined
      : environment?.capabilities?.[UIFN_PORTAL_CONTAINER_CAPABILITY] as RequestedTarget;
    const previous = resolved.current;
    if (previous?.node && previous.ownerDocument === ownerDocument
      && sameContainer(previous.container, container) && previous.fallback === fallback) {
      const { isConnected } = previous.node;
      previous.connected ||= isConnected;
      // Only a container that left the document is looked up again.
      if (isConnected || !previous.connected) return;
    }
    const node = ownerDocument ? resolveTarget(ownerDocument, container, environment) : null;
    resolved.current = { container, fallback, ownerDocument, node, connected: node?.isConnected ?? false };
    setResolvedNode(node);
  });
  // A shadow root given directly needs no lookup, only the lookup's development check for the UIfn stylesheet.
  React.useEffect(() => {
    if (containerNode?.nodeType === 11 && ownerDocument?.defaultView) resolveTarget(ownerDocument, containerNode, environment);
  }, [containerNode, ownerDocument, environment, resolveTarget]);
  const mountNode = containerNode ?? resolvedNode;

  const [fallbackHost, setFallbackHost] = React.useState<HTMLElement | null>(null);
  const needsFallbackHost = !!ownerDocument && mountNode === ownerDocument.documentElement && !ownerDocument.body;
  React.useEffect(() => {
    setPortalReady(true);
    if (!needsFallbackHost || !ownerDocument || !mountNode) return;
    // React 19 redirects an HTML-element portal to document.body. A real
    // element host keeps body-less documents usable without creating a body.
    const host = ownerDocument.createElement('div');
    host.dataset.uifnPortalHost = '';
    mountNode.appendChild(host);
    setFallbackHost(host);
    return () => { host.remove(); setFallbackHost(null); };
  }, [needsFallbackHost, ownerDocument, mountNode]);

  // Portals have no server-rendered owner. Keeping descendants absent until
  // the portal is ready means they mount once under their final portal owner,
  // instead of first mounting in a fragment and then remounting after hydration.
  if (!mountNode || !portalReady || (needsFallbackHost && fallbackHost?.parentNode !== mountNode)) return null;

  try {
    return ReactDOM.createPortal(children, needsFallbackHost ? fallbackHost! : mountNode);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Portals are not currently supported')) {
      return null;
    }
    throw error;
  }
}

export const Portal: React.FC<PortalProps> = PortalHost;
