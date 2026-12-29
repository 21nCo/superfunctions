// @vitest-environment jsdom
import type { UIFnEnvironmentMode, UIFnEnvironmentWarning } from '@uifn/core/environment';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createUIFnDeferredPortal,
  createUIFnPortal,
  resolveUIFnPortalTarget,
  UIFN_PORTAL_CONTAINER_CAPABILITY,
  type UIFnPortalOptions,
  type UIFnPortalTarget,
} from './portal';
import { createUIFnDomScope, type UIFnDomRoot, type UIFnDomScope } from './scope';

let partContainer: HTMLElement;
let defaultContainer: HTMLElement;
let source: HTMLElement;
let node: HTMLElement;
let scopes: UIFnDomScope[] = [];
let warnings: UIFnEnvironmentWarning[] = [];

function appendElement(id: string, parent: ParentNode = document.body): HTMLElement {
  const element = document.createElement('div');
  element.id = id;
  parent.append(element);
  return element;
}

function scopeWith(
  defaultTarget?: UIFnPortalTarget,
  { mode = 'development', root = document }: { mode?: UIFnEnvironmentMode; root?: UIFnDomRoot } = {},
): UIFnDomScope {
  const scope = createUIFnDomScope({
    root,
    environment: {
      mode,
      warn: (warning) => warnings.push(warning),
      capabilities: defaultTarget === undefined ? {} : { [UIFN_PORTAL_CONTAINER_CAPABILITY]: defaultTarget },
    },
  });
  scopes.push(scope);
  return scope;
}

function mount(scope: UIFnDomScope, options: Partial<UIFnPortalOptions> = {}) {
  return createUIFnPortal(scope, { id: 'test-portal', node, ...options });
}

beforeEach(() => {
  partContainer = appendElement('part-container');
  defaultContainer = appendElement('default-container');
  source = appendElement('source');
  node = appendElement('content', source);
});

afterEach(() => {
  scopes.forEach((scope) => scope.destroy());
  scopes = [];
  warnings = [];
  document.body.replaceChildren();
});

const containerForms: ReadonlyArray<[string, (element: HTMLElement) => UIFnPortalTarget]> = [
  ['an element', (element) => element],
  ['a selector', (element) => `#${element.id}`],
  ['a function', (element) => () => element],
];

describe('portal container', () => {
  it.each(containerForms)('mounts in a container given as %s, ahead of the environment default', (_form, toTarget) => {
    const portal = mount(scopeWith(defaultContainer), { target: toTarget(partContainer) });

    expect(node.parentElement).toBe(partContainer);
    expect(portal.target).toBe(partContainer);
    expect(warnings).toEqual([]);

    portal.destroy();
    expect(node.parentElement).toBe(source);
  });

  it.each(containerForms)('mounts in an environment default given as %s when the part has no container', (_form, toTarget) => {
    mount(scopeWith(toTarget(defaultContainer)));

    expect(node.parentElement).toBe(defaultContainer);
    expect(warnings).toEqual([]);
  });

  it('mounts in the body without a container or an environment default', () => {
    mount(scopeWith());

    expect(node.parentElement).toBe(document.body);
  });

  it("mounts in the scope's document after the scope root moves to another document", () => {
    const root = appendElement('scope-root');
    const scope = scopeWith(undefined, { root });
    const frame = document.createElement('iframe');
    document.body.append(frame);
    frame.contentDocument!.body.append(root);
    expect(root.ownerDocument).toBe(frame.contentDocument);

    mount(scope);
    expect(node.parentElement).toBe(document.body);
  });

  it('prefers the environment default over the shadow root of a shadow-rooted scope', () => {
    const shadow = appendElement('host').attachShadow({ mode: 'open' });

    expect(resolveUIFnPortalTarget(scopeWith(undefined, { root: shadow }))).toBe(shadow);
    expect(resolveUIFnPortalTarget(scopeWith(defaultContainer, { root: shadow }))).toBe(defaultContainer);
  });

  it('calls a function when the portal mounts, and not while the portal is disabled', () => {
    const target = vi.fn(() => partContainer);
    const portal = mount(scopeWith(), { target, disabled: true });
    expect(target).not.toHaveBeenCalled();
    expect(node.parentElement).toBe(source);

    portal.update({ disabled: false });
    expect(target).toHaveBeenCalledOnce();
    expect(node.parentElement).toBe(partContainer);
  });

  it('rejects a function that returns null and leaves the node in place', () => {
    expect(() => mount(scopeWith(defaultContainer), { target: () => null }))
      .toThrowError(expect.objectContaining({ code: 'UIFN_DOM_SCOPE_INVALID' }));
    expect(node.parentElement).toBe(source);
  });
});

describe('portal container that is not found', () => {
  it('warns once per deferred portal in development and stays silent in production', () => {
    const scope = scopeWith();
    const options = { id: 'pending-portal', node, target: () => null };
    const portal = createUIFnDeferredPortal(scope, options);
    expect(portal.mounted).toBe(false);
    portal.update({});
    portal.destroy();
    createUIFnDeferredPortal(scope, options).destroy();
    createUIFnDeferredPortal(scope, { ...options, id: 'other-portal' }).destroy();
    createUIFnDeferredPortal(scopeWith(undefined, { mode: 'production' }), options).destroy();

    expect(warnings).toEqual(['pending-portal', 'other-portal'].map((portalId) => expect.objectContaining({
      code: 'UIFN_PORTAL_CONTAINER_NOT_FOUND',
      details: { portalId },
    })));
  });

  it('falls back from an unmatched selector to the environment default with one development warning', () => {
    const scope = scopeWith(defaultContainer);
    const portal = mount(scope, { target: '#missing' });
    portal.update({});
    portal.destroy();
    mount(scope, { target: '#missing' });

    expect(node.parentElement).toBe(defaultContainer);
    expect(warnings).toEqual([expect.objectContaining({
      code: 'UIFN_PORTAL_CONTAINER_NOT_FOUND',
      component: 'Portal',
      message: expect.stringContaining('"#missing"'),
      details: { selector: '#missing' },
    })]);
  });

  it('falls back from an unmatched selector to the body without an environment default', () => {
    mount(scopeWith(), { target: '#missing' });

    expect(node.parentElement).toBe(document.body);
    expect(warnings).toHaveLength(1);
  });

  it.each<[string, UIFnPortalTarget]>([
    ['selector', '#missing-default'],
    ['function', () => null],
  ])('falls back from an environment default %s that finds nothing to the body with one warning', (_form, target) => {
    const portal = mount(scopeWith(target));
    portal.update({});

    expect(node.parentElement).toBe(document.body);
    expect(warnings).toHaveLength(1);
  });

  it('does not warn in production', () => {
    mount(scopeWith(defaultContainer, { mode: 'production' }), { target: '#missing' });

    expect(node.parentElement).toBe(defaultContainer);
    expect(warnings).toEqual([]);
  });

  it('falls back to the body for a bare root, which has no environment', () => {
    expect(resolveUIFnPortalTarget(document, '#missing')).toBe(document.body);
    expect(resolveUIFnPortalTarget(document, '#part-container')).toBe(partContainer);
  });

  describe('with an environment of its own', () => {
    const own = (target: UIFnPortalTarget, mode?: UIFnEnvironmentMode) => ({
      mode,
      warn: (warning: UIFnEnvironmentWarning) => warnings.push(warning),
      capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: target },
    });

    it.each(containerForms)('mounts in its default given as %s, ahead of the scope default', (_form, toTarget) => {
      const scopeDefault = appendElement('scope-default');
      mount(scopeWith(scopeDefault), { environment: own(toTarget(defaultContainer)) });
      expect(node.parentElement).toBe(defaultContainer);
    });

    it('uses the scope default when it sets none of its own', () => {
      const scopeDefault = appendElement('scope-default');
      mount(scopeWith(scopeDefault), { environment: {} });
      expect(node.parentElement).toBe(scopeDefault);
    });

    it.each([
      ['the scope default', undefined, '#missing-default'],
      ['a selector of the portal', '#missing', undefined],
    ])('leaves the warning for %s to the scope when it sets no mode or warn', (_subject, target, scopeTarget) => {
      mount(scopeWith(scopeTarget), { target, environment: {} });
      expect(node.parentElement).toBe(document.body);
      expect(warnings.map(({ code }) => code)).toEqual(['UIFN_PORTAL_CONTAINER_NOT_FOUND']);
    });

    it('reports an unmatched selector to it once, and only outside production', () => {
      const scope = scopeWith(undefined, { mode: 'production' });
      const environment = own(defaultContainer, 'development');
      expect(resolveUIFnPortalTarget(scope, '#missing', environment)).toBe(defaultContainer);
      expect(resolveUIFnPortalTarget(document, '#missing', environment)).toBe(defaultContainer);
      expect(warnings.map(({ code }) => code)).toEqual(['UIFN_PORTAL_CONTAINER_NOT_FOUND']);
      expect(resolveUIFnPortalTarget(scope, '#missing', own(defaultContainer))).toBe(defaultContainer);
      expect(warnings).toHaveLength(1);
    });
  });
});

// jsdom does not style a shadow tree, so these fake what the stylesheet sets there. The real stylesheet is checked in
// uifn/dom/browser/adapters/portal-containers.spec.ts.
it.each(['production', 'development'] as const)('does not read the default container when the target is a function in %s', (mode) => {
  const capabilities = {
    get [UIFN_PORTAL_CONTAINER_CAPABILITY](): never {
      throw new Error('The default container was read.');
    },
  };
  expect(resolveUIFnPortalTarget(document, () => partContainer, { mode, capabilities })).toBe(partContainer);
});

describe('portal container that is a shadow root', () => {
  let shadow: ShadowRoot;
  let stylesheetApplies: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    shadow = defaultContainer.attachShadow({ mode: 'open' });
    stylesheetApplies = false;
    node.setAttribute('data-uifn-component', 'popover');
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => (
      element.getRootNode() === shadow
        ? { getPropertyValue: () => (stylesheetApplies ? 'none' : 'uifn-missing') } as unknown as CSSStyleDeclaration
        : getComputedStyle(element, pseudo)
    ));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const advance = async (ms: number) => {
    await vi.dynamicImportSettled();
    vi.advanceTimersByTime(ms);
  };
  const settle = () => advance(60_000);
  const codes = () => warnings.map(({ code }) => code);
  /** jsdom has no `adoptedStyleSheets`. */
  const adopt = (sheet: object) => Object.defineProperty(shadow, 'adoptedStyleSheets', { configurable: true, value: [sheet] });

  it.each<[string, (root: ShadowRoot) => void]>([
    ['its own target', (root) => { mount(scopeWith(), { target: root }); }],
    ['a function', (root) => { mount(scopeWith(), { target: () => root }); }],
    ['the scope default', (root) => { mount(scopeWith(root)); }],
    ['the default of its own environment', (root) => {
      const capabilities = { [UIFN_PORTAL_CONTAINER_CAPABILITY]: root };
      mount(scopeWith(), { environment: { mode: 'development', warn: (warning) => warnings.push(warning), capabilities } });
    }],
  ])('warns once about the missing stylesheet when it is given as %s', async (_form, open) => {
    open(shadow);
    await settle();
    expect(warnings).toEqual([{
      code: 'UIFN_PORTAL_STYLESHEET_MISSING',
      component: 'Portal',
      message: expect.stringContaining('Add @uifn/components/styles.css inside that shadow root'),
      details: { shadowRoot: shadow },
    }]);

    mount(scopeWith(shadow), { id: 'another-portal', node: appendElement('another', source) });
    await settle();
    expect(warnings).toHaveLength(1);
    expect(shadow.children).toHaveLength(2);
  });

  it.each<[string, () => void]>([
    ['the stylesheet applies in it', () => { stylesheetApplies = true; mount(scopeWith(shadow)); }],
    ['its parts are headless', () => { node.removeAttribute('data-uifn-component'); mount(scopeWith(shadow)); }],
    ['the environment is in production', () => { mount(scopeWith(shadow, { mode: 'production' })); }],
    ['the environment is a test', () => { mount(scopeWith(shadow, { mode: 'test' })); }],
    ['the container is a normal element', () => { mount(scopeWith(partContainer)); }],
    ['it is not in the document', () => { defaultContainer.remove(); mount(scopeWith(shadow)); }],
  ])('does not warn when %s', async (_reason, open) => {
    open();
    await settle();
    expect(warnings).toEqual([]);
  });

  it.each<[string, boolean, string[]]>([
    ['does not warn when the app lets one stylesheet variable inherit', true, []],
    ['still warns when the app sets only one stylesheet variable', false, ['UIFN_PORTAL_STYLESHEET_MISSING']],
  ])('%s', async (_name, othersApply, expected) => {
    vi.mocked(window.getComputedStyle).mockImplementation(() => ({
      getPropertyValue: (name: string) => ((name === '--uifn-component-bg') === othersApply ? 'uifn-missing' : 'Canvas'),
    }) as unknown as CSSStyleDeclaration);
    mount(scopeWith(shadow));
    await settle();
    expect(codes()).toEqual(expected);
  });

  it('leaves the warning to the next environment that can report it', async () => {
    mount(scopeWith(shadow), { environment: { mode: 'development' } });
    await settle();
    expect(warnings).toEqual([]);
    mount(scopeWith(shadow), { id: 'another-portal', node: appendElement('another', source) });
    await settle();
    expect(codes()).toEqual(['UIFN_PORTAL_STYLESHEET_MISSING']);
  });

  it.each<[string, () => object]>([
    ['is empty', () => ({ cssRules: [] })],
    ['still loads an import', () => ({ cssRules: [{ styleSheet: null }] })],
    ['still loads in Firefox', () => ({ get cssRules() { throw new DOMException('Loading', 'InvalidAccessError'); } })],
  ])('waits while a stylesheet in it %s, then reports the result', async (_state, pending) => {
    adopt(pending());
    mount(scopeWith(shadow));
    await advance(2_000);
    expect(warnings).toEqual([]);

    adopt({ cssRules: [{}] });
    await settle();
    expect(codes()).toEqual(['UIFN_PORTAL_STYLESHEET_MISSING']);
  });

  it('reports the shadow root when another stylesheet in it has loaded but cannot be read', async () => {
    adopt({ get cssRules() { throw new DOMException('Another origin', 'SecurityError'); } });
    mount(scopeWith(shadow));
    await advance(500);
    expect(codes()).toEqual(['UIFN_PORTAL_STYLESHEET_MISSING']);
    await settle();
    expect(warnings).toHaveLength(1);
  });

  it('still warns when the app sets every documented variable without the stylesheet', async () => {
    vi.mocked(window.getComputedStyle).mockImplementation(() => ({
      getPropertyValue: (name: string) => (name.startsWith('--uifn-component-') ? 'Canvas' : 'uifn-missing'),
    }) as unknown as CSSStyleDeclaration);
    mount(scopeWith(shadow));
    await settle();
    expect(codes()).toEqual(['UIFN_PORTAL_STYLESHEET_MISSING']);
  });

  it('stops checking a stylesheet that never settles', async () => {
    adopt({ cssRules: [] });
    mount(scopeWith(shadow));
    await settle();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    expect(warnings).toEqual([]);
  });

  it('checks again for a later popup, after the stylesheet was removed', async () => {
    stylesheetApplies = true;
    mount(scopeWith(shadow));
    await settle();
    stylesheetApplies = false;
    mount(scopeWith(shadow), { id: 'another-portal', node: appendElement('another', source) });
    await settle();
    expect(codes()).toEqual(['UIFN_PORTAL_STYLESHEET_MISSING']);
  });

  it('stays silent when a link loads the stylesheet late', async () => {
    const link = document.createElement('link');
    link.setAttribute('rel', 'stylesheet');
    shadow.append(link);
    mount(scopeWith(shadow));
    await advance(2_000);
    stylesheetApplies = true;
    await settle();
    expect(warnings).toEqual([]);
  });
});
