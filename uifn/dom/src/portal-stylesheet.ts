import type { UIFnEnvironment } from '@uifn/core/environment';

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
export function checkShadowRoot(root: ShadowRoot, warn: UIFnEnvironment['warn'], delay = 500): void {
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
