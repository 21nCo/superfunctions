import type { UIFnEnvironment, UIFnEnvironmentMode } from '@uifn/core/environment';
import { createUIFnError } from '@uifn/core/errors';
import type { UIFnDomRoot, UIFnDomScope } from './scope';
import { queryUIFnSelector } from './selector';

/**
 * Where a portal mounts: an element or shadow root, a selector looked up in the scope root, or a function
 * called each time the portal mounts.
 */
export type UIFnPortalTarget = Element | ShadowRoot | string | (() => Element | ShadowRoot | null);

/**
 * The environment capability that holds the default `UIFnPortalTarget` for portals without a target of their own:
 * `environment: { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: element } }`.
 */
export const UIFN_PORTAL_CONTAINER_CAPABILITY = 'portalContainer';

/** What portals read from an environment: the default container, and how to report one that is missing. */
export type UIFnPortalEnvironment = Pick<UIFnEnvironment, 'capabilities' | 'mode' | 'warn'>;

export interface UIFnPortalOptions {
  readonly id: string;
  readonly node: Node;
  readonly target?: UIFnPortalTarget;
  /**
   * Read before the scope's environment, whose default container applies when this one sets none. Adapters share one
   * scope per document, so each primitive passes the environment its own root was given.
   */
  readonly environment?: UIFnPortalEnvironment;
  readonly disabled?: boolean;
  readonly restoreOnDestroy?: boolean;
  readonly registerBranch?: (element: Element) => () => void;
}

export interface UIFnPortalHandle {
  readonly id: string;
  readonly mounted: boolean;
  readonly target: Element | ShadowRoot | null;
  /** Re-reads the size and density the node carries from where it was rendered (see `createUIFnPortal`). */
  refreshContext(): void;
  update(options: Partial<Omit<UIFnPortalOptions, 'id' | 'node'>>): void;
  destroy(): void;
}

function isElement(value: unknown): value is Element {
  return !!value && typeof value === 'object' && (value as Node).nodeType === 1;
}

function escapeAttribute(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

// Styled layers size rows from their component root's `data-uifn-size` and from the nearest
// `data-uifn-density`. A node portalled out of that subtree loses both, so it carries them.
const CONTEXT_ATTRIBUTES = {
  'data-uifn-size': 'data-uifn-portal-size',
  'data-uifn-density': 'data-uifn-portal-density',
} as const;
type ContextAttribute = keyof typeof CONTEXT_ATTRIBUTES;
const contextAttributes = Object.keys(CONTEXT_ATTRIBUTES) as ContextAttribute[];

function contextValue(origin: Element | null, component: string | null, name: ContextAttribute, ownRoot: boolean): string | null {
  if (!origin) return null;
  if (name === 'data-uifn-density') {
    const nearest = origin.closest('[data-uifn-density], [data-uifn-portal-density]');
    return nearest?.getAttribute(name) ?? nearest?.getAttribute(CONTEXT_ATTRIBUTES[name]) ?? null;
  }
  // Size belongs to the root of the node's own component, never to an unrelated sized ancestor. An origin that is
  // that root itself (a framework-owned portal's committed root) gives its explicit size even without a styled marker.
  if (!component) return null;
  if (ownRoot && origin.hasAttribute(name)) return origin.getAttribute(name);
  return origin.closest(`[data-uifn-component="${escapeAttribute(component)}"][data-uifn-part="root"]`)?.getAttribute(name) ?? null;
}

/**
 * The size and density attributes a node of `component` rendered at `origin` would inherit there,
 * for a framework that portals the node itself: its own component root's `data-uifn-size` and the
 * nearest `data-uifn-density`.
 */
export function readUIFnPortalContext(origin: Element | null, component: string | null, ownRoot = false): Partial<Record<ContextAttribute, string>> {
  const context: Partial<Record<ContextAttribute, string>> = {};
  for (const name of contextAttributes) {
    const value = contextValue(origin, component, name, ownRoot);
    if (value !== null) context[name] = value;
  }
  return context;
}

/** Write inherited styling defaults without touching attributes owned by the caller. */
function syncUIFnPortalContext(element: Element, origin: Element | null, ownRoot = false): void {
  const context = readUIFnPortalContext(origin, element.getAttribute('data-uifn-component'), ownRoot);
  for (const name of contextAttributes) {
    const attribute = CONTEXT_ATTRIBUTES[name];
    const value = context[name];
    if (value === undefined) element.removeAttribute(attribute);
    else if (element.getAttribute(attribute) !== value) element.setAttribute(attribute, value);
  }
}

/**
 * Keep a framework-owned portal in sync with changes to its committed source ancestors. `origin` is the
 * committed root of the portal's own compound, so its explicit size applies even when the root is headless.
 */
export function observeUIFnPortalContext(element: Element, origin: Element): () => void {
  const sync = () => syncUIFnPortalContext(element, origin, true);
  sync();
  const Observer = origin.ownerDocument.defaultView?.MutationObserver;
  if (!Observer) return () => syncUIFnPortalContext(element, null);
  const sourceAttributes = [...contextAttributes, 'data-uifn-portal-density', 'data-uifn-component', 'data-uifn-part'];
  let ancestry: Node[] = [];
  const observer = new Observer((records) => {
    if (records.some(({ type }) => type === 'childList')) observeAncestry();
    sync();
  });
  const observeAncestry = () => {
    const next: Node[] = [];
    for (let node: Node | null = origin; node; node = node.parentNode) next.push(node);
    if (next.length === ancestry.length && next.every((node, index) => node === ancestry[index])) return;
    ancestry = next;
    observer.disconnect();
    observer.observe(element, { attributeFilter: ['data-uifn-component'] });
    // A move changes an old ancestor's child list. Rebind so later attribute edits on the
    // destination reach this popup too. Watch the document for reinsertion if detached.
    for (const node of ancestry) {
      observer.observe(node, {
        childList: true,
        ...(isElement(node) ? { attributeFilter: sourceAttributes } : {}),
      });
    }
    if (!origin.isConnected) observer.observe(origin.ownerDocument, { childList: true, subtree: true });
  };
  observeAncestry();
  return () => {
    observer.disconnect();
    syncUIFnPortalContext(element, null);
  };
}

function isDomScope(value: UIFnDomScope | UIFnDomRoot): value is UIFnDomScope {
  return 'document' in value && 'environment' in value && 'query' in value;
}

/** The default container and warning channel in force for one portal. */
interface PortalDefaults {
  /** Identifies the environment, which reports a given problem once. */
  readonly source: object;
  /** Read only when the portal has no target of its own that applies. */
  readonly readTarget: () => UIFnPortalTarget | null | undefined;
  readonly mode: UIFnEnvironmentMode;
  readonly warn?: UIFnEnvironment['warn'];
}

function portalDefaults(scope: UIFnDomScope | null, environment?: UIFnPortalEnvironment): PortalDefaults | null {
  const readTarget: PortalDefaults['readTarget'] = () => (
    environment?.capabilities?.[UIFN_PORTAL_CONTAINER_CAPABILITY] as UIFnPortalTarget | null | undefined
  ) ?? scope?.environment.getCapability<UIFnPortalTarget | null>(UIFN_PORTAL_CONTAINER_CAPABILITY);
  // An environment that says nothing about warnings leaves them to the scope, as it does the default container.
  if (environment && (!scope || environment.mode !== undefined || environment.warn !== undefined)) {
    const { mode = 'production' } = environment;
    return {
      source: environment,
      readTarget,
      mode,
      warn: mode === 'production' || !environment.warn ? undefined : (warning) => environment.warn?.(warning),
    };
  }
  return scope && {
    source: scope,
    readTarget,
    mode: scope.environment.mode,
    warn: scope.environment.mode === 'production' ? undefined : (warning) => scope.environment.warn(warning),
  };
}

const warnedTargets = new WeakMap<object, Set<string>>();

/** Bindings remount portals often, so each environment reports a given problem once. */
function warnPortalTarget({ source, warn }: PortalDefaults, message: string, details: Readonly<Record<string, unknown>>): void {
  if (!warn) return;
  const warned = warnedTargets.get(source) ?? new Set<string>();
  if (warned.has(message)) return;
  warnedTargets.set(source, warned.add(message));
  warn({ code: 'UIFN_PORTAL_CONTAINER_NOT_FOUND', component: 'Portal', message, details });
}

/** `@uifn/components/styles.css` sets this on every styled part that is open. It is internal, unlike the `--uifn-component-*` variables, which an app may set without the stylesheet. */
const STYLESHEET_VARIABLE = '--uifn-part-accent';
/** Shadow roots that wait for their stylesheet check or were reported. */
const checkedShadowRoots = new WeakSet<ShadowRoot>();

/** Reads the variable below a parent that overrides it, because a shadow root inherits the page's value. */
function hasUIfnStylesheet(root: ShadowRoot, view: Window): boolean {
  const parent = root.ownerDocument.createElement('div');
  const part = parent.appendChild(root.ownerDocument.createElement('div'));
  parent.style.setProperty(STYLESHEET_VARIABLE, 'uifn-missing');
  part.setAttribute('data-uifn-component', '');
  part.setAttribute('data-state', 'open');
  root.append(parent);
  const applies = view.getComputedStyle(part).getPropertyValue(STYLESHEET_VARIABLE).trim() !== 'uifn-missing';
  parent.remove();
  return applies;
}

/** Whether a stylesheet, or one it imports, is empty or still loading. */
function isUnsettled(sheet: CSSStyleSheet | null): boolean {
  try {
    const rules = Array.from(sheet?.cssRules ?? []);
    return !rules.length || rules.some((rule) => 'styleSheet' in rule && isUnsettled((rule as CSSImportRule).styleSheet));
  } catch (error) {
    // A loaded stylesheet of another origin throws a SecurityError; Firefox throws another error while one loads.
    return (error as Error).name !== 'SecurityError';
  }
}

/** Page styles do not reach into a shadow root, so development reports one that has styled parts but no stylesheet. */
function checkShadowRoot(root: ShadowRoot, warn: UIFnEnvironment['warn'], delay = 500): void {
  const view = root.ownerDocument.defaultView;
  if (!view || checkedShadowRoots.has(root)) return;
  checkedShadowRoots.add(root);
  // The popup mounts after this lookup, and the app may still be adding its styles.
  view.setTimeout(() => {
    checkedShadowRoots.delete(root);
    // Headless parts carry no `data-uifn-component` and need no stylesheet.
    if (!root.isConnected || !root.querySelector('[data-uifn-component]') || hasUIfnStylesheet(root, view)) return;
    // Read from the elements, because WebKit lists a sheet in `root.styleSheets` only once its imports have loaded.
    const elements = root.querySelectorAll<HTMLStyleElement | HTMLLinkElement>('style, link[rel~="stylesheet" i]');
    if ([...Array.from(elements, ({ sheet }) => sheet), ...(root.adoptedStyleSheets ?? [])].some(isUnsettled)) {
      if (delay < 30_000) checkShadowRoot(root, warn, delay * 2);
      return;
    }
    checkedShadowRoots.add(root);
    warn?.({
      code: 'UIFN_PORTAL_STYLESHEET_MISSING',
      component: 'Portal',
      message: 'Popups mount in a shadow root without the UIfn stylesheet, so they show unstyled. Add @uifn/components/styles.css inside that shadow root, as a <style>, a <link> or an adopted stylesheet.',
      details: { shadowRoot: root },
    });
  }, delay);
}

function resolveDefaultPortalTarget(root: UIFnDomRoot, defaults: PortalDefaults): Element | ShadowRoot | null {
  const target = defaults.readTarget();
  if (!target) return null;
  const resolved = typeof target === 'function' ? target() : typeof target === 'string' ? queryUIFnSelector(root, target) : target;
  if (!resolved) {
    warnPortalTarget(
      defaults,
      `The environment's default portal container${typeof target === 'string' ? ` "${target}"` : ''} was not found. Portals mount in the root's default container instead.`,
      typeof target === 'string' ? { selector: target } : {},
    );
  }
  return resolved;
}

/**
 * Resolve where a portal mounts: its own `target`, then the environment's default container (see
 * `UIFN_PORTAL_CONTAINER_CAPABILITY`), then the shadow root or the document's body. A selector that matches
 * nothing, or is malformed, falls through to the next step with a development warning. A `target` function that
 * returns null resolves to null. The given environment comes before the scope's. A bare root has none of its own, so
 * without a given environment neither the default container nor the warnings apply. In development, a shadow root
 * that holds styled parts without the UIfn stylesheet is reported once.
 */
export function resolveUIFnPortalTarget(
  scopeOrRoot: UIFnDomScope | UIFnDomRoot,
  target?: UIFnPortalTarget | null,
  environment?: UIFnPortalEnvironment,
): Element | ShadowRoot | null {
  const scope = isDomScope(scopeOrRoot) ? scopeOrRoot : null;
  const root = scope?.root ?? scopeOrRoot as UIFnDomRoot;
  const defaults = portalDefaults(scope, environment);
  const resolved = findPortalTarget(scope, root, target, defaults);
  if (defaults?.mode === 'development' && defaults.warn && resolved?.nodeType === 11) checkShadowRoot(resolved as ShadowRoot, defaults.warn);
  return resolved;
}

function findPortalTarget(scope: UIFnDomScope | null, root: UIFnDomRoot, target?: UIFnPortalTarget | null, defaults?: PortalDefaults | null): Element | ShadowRoot | null {
  if (typeof target === 'function') return target();
  if (typeof target === 'string') {
    const match = queryUIFnSelector(root, target);
    if (match) return match;
    if (defaults) {
      warnPortalTarget(
        defaults,
        `The portal container "${target}" matches nothing in the scope root. The portal mounts in the default container instead.`,
        { selector: target },
      );
    }
  } else if (target) return target;
  const defaultTarget = defaults && resolveDefaultPortalTarget(root, defaults);
  if (defaultTarget) return defaultTarget;
  if (root.nodeType === 11) return root as ShadowRoot;
  const document = scope?.document ?? (root.nodeType === 9 ? root as Document : root.ownerDocument);
  return document?.body ?? document?.documentElement ?? null;
}

const mountedTargets = new WeakMap<Node, Element | ShadowRoot>();

/** The container a live `createUIFnPortal` handle moved `node` into, whoever holds that handle; null when none did. */
export function getUIFnPortalMountTarget(node: Node): Element | ShadowRoot | null {
  return mountedTargets.get(node) ?? null;
}

export function createUIFnPortal(
  scope: UIFnDomScope,
  initialOptions: UIFnPortalOptions,
): UIFnPortalHandle {
  scope.assertAlive('create portal');
  let options = initialOptions;
  let destroyed = false;
  let mountedTarget: Element | ShadowRoot | null = null;
  let releaseBranch: () => void = () => undefined;
  const node = options.node;
  const originalParent = node.parentNode;
  const originalNextSibling = node.nextSibling;
  const placeholder = scope.document.createComment(`uifn-portal:${options.id}`);
  if (originalParent) originalParent.insertBefore(placeholder, node);
  const element = isElement(node) ? node : null;
  const previousPortalId = element?.getAttribute('data-uifn-portal-id') ?? null;
  const clearContext = () => {
    if (element) syncUIFnPortalContext(element, null);
  };
  const applyContext = () => {
    if (!element || !mountedTarget) return;
    const origin = placeholder.parentElement ?? (isElement(originalParent) ? originalParent : null);
    syncUIFnPortalContext(element, origin);
  };
  const releaseResource = scope.track('portal', () => undefined, options.id);

  const assertAlive = (operation: string) => {
    scope.assertAlive(operation);
    if (!destroyed) return;
    throw createUIFnError({
      code: 'UIFN_DOM_SERVICE_DESTROYED',
      package: '@uifn/dom',
      component: 'Portal',
      message: `Cannot ${operation} after the portal is destroyed.`,
    });
  };

  // Options are committed and the branch released only once the new target is accepted, so a rejected
  // update leaves the mounted portal as it was.
  const move = (nextOptions: UIFnPortalOptions) => {
    if (nextOptions.disabled) {
      // A disabled portal does not mount, so its target is neither called nor looked up.
      options = nextOptions;
      releaseBranch();
      releaseBranch = () => undefined;
      if (originalParent && placeholder.parentNode === originalParent) {
        originalParent.insertBefore(node, placeholder.nextSibling);
      }
      mountedTarget = null;
      mountedTargets.delete(node);
      clearContext();
      return;
    }
    const target = resolveUIFnPortalTarget(scope, nextOptions.target, nextOptions.environment);
    if (!target) {
      throw createUIFnError({
        code: 'UIFN_DOM_SCOPE_INVALID',
        package: '@uifn/dom',
        component: 'Portal',
        message: `Portal ${nextOptions.id} could not resolve its target in the injected root.`,
        details: { portalId: nextOptions.id },
      });
    }
    if (element) {
      const selector = `[data-uifn-portal-id="${escapeAttribute(nextOptions.id)}"]`;
      const duplicate = target.querySelector<Element>(selector) ?? scope.query<Element>(selector);
      if (duplicate && duplicate !== element) {
        throw createUIFnError({
          code: 'UIFN_PORTAL_HYDRATION_DUPLICATE',
          package: '@uifn/dom',
          component: 'Portal',
          message: `Portal ${nextOptions.id} would create a duplicate hydrated node.`,
          details: { portalId: nextOptions.id },
        });
      }
    }
    options = nextOptions;
    releaseBranch();
    releaseBranch = () => undefined;
    if (element) element.setAttribute('data-uifn-portal-id', options.id);
    target.appendChild(node);
    // Register after the move so shadow-root ownership and composed ancestry are
    // observable to the branch callback.
    if (element && options.registerBranch) releaseBranch = options.registerBranch(element);
    mountedTarget = target;
    mountedTargets.set(node, target);
    applyContext();
    scope.environment.trace({
      kind: 'dom-portal',
      operation: 'mount',
      timestamp: scope.environment.now(),
      details: { portalId: options.id, targetNodeName: target.nodeName },
    });
  };

  try {
    move(options);
  } catch (error) {
    releaseBranch();
    mountedTargets.delete(node);
    clearContext();
    if (element) {
      if (previousPortalId === null) element.removeAttribute('data-uifn-portal-id');
      else element.setAttribute('data-uifn-portal-id', previousPortalId);
    }
    if (originalParent) originalParent.insertBefore(node, placeholder.nextSibling);
    placeholder.remove();
    releaseResource();
    throw error;
  }

  return {
    id: options.id,
    get mounted() {
      return mountedTarget !== null;
    },
    get target() {
      return mountedTarget;
    },
    refreshContext() {
      if (!destroyed) applyContext();
    },
    update(next) {
      assertAlive('update portal');
      move({ ...options, ...next });
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      releaseBranch();
      clearContext();
      if (element) {
        if (previousPortalId === null) element.removeAttribute('data-uifn-portal-id');
        else element.setAttribute('data-uifn-portal-id', previousPortalId);
      }
      if (options.restoreOnDestroy !== false && originalParent) {
        const reference = originalNextSibling?.parentNode === originalParent
          ? originalNextSibling
          : placeholder.parentNode === originalParent
            ? placeholder.nextSibling
            : null;
        originalParent.insertBefore(node, reference);
      } else {
        (node as Node & ChildNode).remove();
      }
      placeholder.remove();
      mountedTarget = null;
      mountedTargets.delete(node);
      releaseResource();
    },
  };
}
