import type { UIFnEnvironment } from '@uifn/core/environment';
import { UIFN_PORTAL_CONTAINER_CAPABILITY, type UIFnPortalTarget } from '@uifn/dom';
import stylesheet from '../../../components/src/styles.css?inline';
import stylesheetUrl from '../../../components/src/styles.css?url';

export interface PortalScenarioOptions {
  readonly container?: UIFnPortalTarget;
  readonly environment?: UIFnEnvironment;
  readonly nestedPopups?: boolean;
  readonly popupContainer?: HTMLElement;
  /** What the styled components add to each portaled part; headless parts have none of it. */
  readonly marker?: Readonly<Record<'data-uifn-component', string>>;
}

declare global {
  interface Window {
    /** Codes of the environment warnings in a `portal-stylesheet-*` scenario. */
    __UIFN_PORTAL_WARNINGS__?: string[];
  }
}

export const PORTAL_CONTAINER_ID = 'app-portal-root';
export const PORTAL_ITEMS = [{ value: 'alpha', label: 'Alpha' }];
/** Reads a variable that only the container defines. */
export const PORTAL_CONTENT_CSS = 'color: var(--app-accent)';

/** The app's own themed overlay root, next to the scenario. */
function appPortalRoot(): HTMLElement {
  const container = document.createElement('div');
  container.id = PORTAL_CONTAINER_ID;
  container.style.setProperty('--app-accent', 'rgb(12, 34, 56)');
  document.body.append(container);
  return container;
}

/** Styled popups in a shadow root of a page that has the UIfn stylesheet and an element that sets its variables. */
function styledShadowRoot(): ShadowRoot {
  const pageStyles = document.createElement('style');
  pageStyles.textContent = stylesheet;
  document.head.append(pageStyles);
  const container = appPortalRoot();
  container.setAttribute('data-uifn-component', 'card');
  return container.attachShadow({ mode: 'open' });
}

function reportingEnvironment(mode: UIFnEnvironment['mode'], target?: UIFnPortalTarget): UIFnEnvironment {
  const codes: string[] = window.__UIFN_PORTAL_WARNINGS__ = [];
  return {
    mode,
    warn: ({ code }) => codes.push(code),
    capabilities: target ? { [UIFN_PORTAL_CONTAINER_CAPABILITY]: target } : {},
  };
}

const marker = { 'data-uifn-component': 'popover' } as const;

function styledShadowScenario(prepare: (shadow: ShadowRoot) => void): () => PortalScenarioOptions {
  return () => {
    const container = styledShadowRoot();
    prepare(container);
    return { container, environment: reportingEnvironment('development'), marker };
  };
}

/** The page's load event waits for a stylesheet that is added before it, and the spec opens the page before it answers. */
function afterLoad(append: () => void): void {
  if (document.readyState === 'complete') append();
  else window.addEventListener('load', append, { once: true });
}

function appendLink(shadow: ShadowRoot, href: string): void {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  shadow.append(link);
}

// An app whose themed overlay root sits inside its own root, next to its content.
function nestedContainer(nestedPopups = false, separate = false): PortalScenarioOptions {
  const app = document.createElement('div');
  const main = document.createElement('button');
  main.textContent = 'App background';
  const container = appPortalRoot();
  app.append(main, container);
  document.body.append(app);
  let popupContainer: HTMLElement | undefined;
  if (separate) {
    const wrapper = document.createElement('div');
    wrapper.id = 'popovers';
    const besidePopup = document.createElement('button');
    besidePopup.textContent = 'Popup background';
    besidePopup.setAttribute('aria-hidden', 'false');
    besidePopup.style.pointerEvents = 'auto';
    popupContainer = document.createElement('div');
    popupContainer.id = 'popup-target';
    wrapper.append(besidePopup, popupContainer);
    app.append(wrapper);
  }
  return { nestedPopups, popupContainer, environment: { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: container } } };
}

/** Each scenario mounts the same popups with one container form, or with only an environment default. */
export const PORTAL_SCENARIOS: Readonly<Record<string, () => PortalScenarioOptions>> = {
  'portal-element': () => ({ container: appPortalRoot() }),
  'portal-selector': () => {
    appPortalRoot();
    return { container: `#${PORTAL_CONTAINER_ID}` };
  },
  'portal-function': () => {
    const container = appPortalRoot();
    return { container: () => container };
  },
  'portal-environment-default': () => ({
    environment: { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: appPortalRoot() } },
  }),
  // An app that keeps its themed overlays in a web component, next to other content of that component.
  'portal-shadow-environment-default': () => {
    const shadow = appPortalRoot().attachShadow({ mode: 'open' });
    const sibling = document.createElement('button');
    sibling.textContent = 'Shadow background';
    shadow.append(sibling);
    return { environment: { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: shadow } } };
  },
  'portal-nested-environment-default': () => nestedContainer(),
  'portal-nested-popups': () => nestedContainer(true),
  'portal-separate-nested-popups': () => nestedContainer(true, true),
  'portal-stylesheet-missing': styledShadowScenario(() => undefined),
  'portal-stylesheet-missing-default': () => ({ environment: reportingEnvironment('development', styledShadowRoot()), marker }),
  'portal-stylesheet-missing-headless': () => ({ container: styledShadowRoot(), environment: reportingEnvironment('development') }),
  'portal-stylesheet-missing-production': () => ({ container: styledShadowRoot(), environment: reportingEnvironment('production'), marker }),
  'portal-stylesheet-element': () => ({ container: appPortalRoot(), environment: reportingEnvironment('development'), marker }),
  'portal-stylesheet-style': styledShadowScenario((shadow) => {
    shadow.append(Object.assign(document.createElement('style'), { textContent: stylesheet }));
  }),
  'portal-stylesheet-adopted': styledShadowScenario((shadow) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(stylesheet);
    shadow.adoptedStyleSheets = [sheet];
  }),
  'portal-stylesheet-missing-override': styledShadowScenario((shadow) => {
    shadow.append(Object.assign(document.createElement('style'), {
      textContent: '[data-uifn-component] { --uifn-component-bg: white; --uifn-component-fg: navy; --uifn-component-border: navy; }',
    }));
  }),
  'portal-stylesheet-inherit': styledShadowScenario((shadow) => {
    shadow.append(Object.assign(document.createElement('style'), {
      textContent: `${stylesheet}\n[data-uifn-component] { --uifn-component-bg: inherit; }`,
    }));
  }),
  // The spec holds back the answer to `late` requests.
  'portal-stylesheet-link': styledShadowScenario((shadow) => afterLoad(() => appendLink(shadow, `${stylesheetUrl}?late`))),
  'portal-stylesheet-import': styledShadowScenario((shadow) => afterLoad(() => {
    shadow.append(Object.assign(document.createElement('style'), { textContent: `@import "${stylesheetUrl}?late";` }));
  })),
  'portal-stylesheet-other-origin': styledShadowScenario((shadow) => afterLoad(() => appendLink(shadow, 'http://other-origin.test/other.css'))),
  'portal-stylesheet-other-link': styledShadowScenario((shadow) => afterLoad(() => appendLink(shadow, '/other.css?late'))),
};
