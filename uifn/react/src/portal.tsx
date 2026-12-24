import { resolveUIFnPortalTarget, type UIFnPortalEnvironment, type UIFnPortalTarget } from '@uifn/dom';
import React from 'react';
import ReactDOM from 'react-dom';

export interface PortalProps {
  children?: React.ReactNode;
  /**
   * An element or shadow root, a selector, or a function called when the portal mounts. The portal renders nothing while
   * the function returns null, and calls it again after the next render.
   */
  container?: UIFnPortalTarget | null;
  /** The environment whose `portalContainer` capability is the default container. */
  environment?: UIFnPortalEnvironment;
  /** The document that selectors and the default body belong to; the page's when absent. */
  ownerDocument?: Document | null;
}

export const Portal: React.FC<PortalProps> = ({ children, container, environment, ownerDocument: givenDocument }) => {
  const [portalReady, setPortalReady] = React.useState(false);
  const containerNode = container && typeof container === 'object' ? container : null;
  const ownerDocument = containerNode?.ownerDocument
    ?? givenDocument
    ?? (typeof document === 'undefined' ? null : document);
  const [resolvedNode, setResolvedNode] = React.useState<Element | ShadowRoot | null>(null);
  const resolvedFrom = React.useRef<{ container?: UIFnPortalTarget | null; ownerDocument: Document | null } | null>(null);
  // Resolved after the commit, so selectors and refs reach elements that the same render created.
  React.useEffect(() => {
    if (containerNode) return;
    const previous = resolvedFrom.current;
    // An inline function is new on every render, so only a mount or a lost container calls it again.
    const sameContainer = previous?.container === container
      || (typeof previous?.container === 'function' && typeof container === 'function');
    if (resolvedNode?.isConnected && sameContainer && previous?.ownerDocument === ownerDocument) return;
    resolvedFrom.current = { container, ownerDocument };
    setResolvedNode(ownerDocument ? resolveUIFnPortalTarget(ownerDocument, container, environment) : null);
  });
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
};
