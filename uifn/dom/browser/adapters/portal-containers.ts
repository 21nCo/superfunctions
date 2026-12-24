import type { UIFnEnvironment } from '@uifn/core/environment';
import { UIFN_PORTAL_CONTAINER_CAPABILITY, type UIFnPortalTarget } from '@uifn/dom';

export interface PortalScenarioOptions {
  readonly container?: UIFnPortalTarget;
  readonly environment?: UIFnEnvironment;
}

export const PORTAL_CONTAINER_ID = 'app-portal-root';
export const PORTAL_ITEMS = [{ value: 'alpha', label: 'Alpha' }];
/** Reads a variable that only the themed root around the container defines. */
export const PORTAL_CONTENT_CSS = 'color: var(--app-accent)';

/** The app's own overlay root, inside a themed root next to the scenario. */
function appPortalRoot(): HTMLElement {
  const themed = document.createElement('div');
  themed.style.setProperty('--app-accent', 'rgb(12, 34, 56)');
  const container = document.createElement('div');
  container.id = PORTAL_CONTAINER_ID;
  themed.append(container);
  document.body.append(themed);
  return container;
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
};
