// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUIFnModalManager } from './modal';
import { createUIFnDomScope, type UIFnDomRoot, type UIFnDomScope } from './scope';

let scopes: UIFnDomScope[] = [];
let background: HTMLElement;
let app: HTMLElement;
let host: HTMLElement;
let shadow: ShadowRoot;

function append(parent: ParentNode, id: string): HTMLElement {
  const element = document.createElement('div');
  element.id = id;
  element.textContent = id;
  parent.append(element);
  return element;
}

function openModal(content: HTMLElement, root: UIFnDomRoot = document, portalNode?: HTMLElement) {
  const scope = createUIFnDomScope({ root });
  scopes.push(scope);
  return createUIFnModalManager(scope).acquire({ content, portalNode, lockScroll: false });
}

const isolated = (...elements: HTMLElement[]) =>
  elements.map((element) => element.getAttribute('aria-hidden') === 'true' && element.inert === true);

beforeEach(() => {
  background = append(document.body, 'background');
  app = append(document.body, 'app');
  host = append(app, 'host');
  shadow = host.attachShadow({ mode: 'open' });
});

afterEach(() => {
  scopes.forEach((scope) => scope.destroy());
  scopes = [];
  document.body.replaceChildren();
});

describe('modal isolation across shadow roots', () => {
  it('keeps the shadow host around the content usable and isolates the rest of both trees', () => {
    const sibling = append(shadow, 'sibling');
    const content = append(append(shadow, 'portal'), 'content');
    const modal = openModal(content);
    expect(isolated(background, sibling)).toEqual([true, true]);
    expect(isolated(app, host, content.parentElement!, content)).toEqual([false, false, false, false]);

    modal.destroy();
    expect(isolated(background, sibling)).toEqual([false, false]);
    expect(background.hasAttribute('aria-hidden') || sibling.hasAttribute('aria-hidden')).toBe(false);
  });

  it('reaches content through nested shadow roots', () => {
    const outerSibling = append(shadow, 'outer-sibling');
    const innerHost = append(shadow, 'inner-host');
    const inner = innerHost.attachShadow({ mode: 'open' });
    const innerSibling = append(inner, 'inner-sibling');
    const content = append(inner, 'content');
    openModal(content);
    expect(isolated(background, outerSibling, innerSibling)).toEqual([true, true, true]);
    expect(isolated(app, innerHost, content)).toEqual([false, false, false]);
  });

  it('keeps a branch in a shadow tree usable while the content is in the document', () => {
    const content = append(document.body, 'content');
    const branch = append(shadow, 'branch');
    const modal = openModal(content);
    expect(isolated(app)).toEqual([true]);
    const release = modal.addBranch(branch);
    expect(isolated(background, app, content)).toEqual([true, false, false]);
    release();
    expect(isolated(app)).toEqual([true]);
  });

  it('keeps isolating the content siblings when their shadow host is a branch', () => {
    const sibling = append(shadow, 'sibling');
    openModal(append(shadow, 'content')).addBranch(host);
    expect(isolated(sibling, app)).toEqual([true, false]);
  });

  it('leaves elements outside the scope root alone', () => {
    const scopeRoot = append(shadow, 'scope-root');
    const outside = append(shadow, 'outside');
    const inside = append(scopeRoot, 'inside');
    openModal(append(scopeRoot, 'content'), scopeRoot);
    expect(isolated(inside)).toEqual([true]);
    expect(isolated(outside, background, app)).toEqual([false, false, false]);
  });
});

describe('modal isolation around a nested portal container', () => {
  it('isolates the siblings at every level up to the body and keeps the parts of the portal usable', () => {
    const main = append(app, 'main');
    const overlays = append(app, 'overlays');
    const sibling = append(overlays, 'sibling');
    const popup = append(overlays, 'popup');
    popup.setAttribute('data-uifn-portal-id', 'test-popup');
    const portal = append(overlays, 'portal');
    const backdrop = append(portal, 'backdrop');
    const content = append(portal, 'content');
    const modal = openModal(content, document, portal);
    expect(isolated(background, host, main, sibling)).toEqual([true, true, true, true]);
    expect(main.style.pointerEvents).toBe('none');
    expect(isolated(app, overlays, portal, backdrop, content, popup)).toEqual([false, false, false, false, false, false]);

    modal.destroy();
    expect(isolated(background, host, main, sibling)).toEqual([false, false, false, false]);
    expect(main.style.pointerEvents).toBe('');
  });

  it('isolates within a separate popup wrapper and leaves an empty target ready for a later popup', () => {
    const dialogs = append(app, 'dialogs');
    const dialog = append(dialogs, 'dialog');
    const popovers = append(app, 'popovers');
    const related = append(append(popovers, 'popup-container'), 'related');
    related.setAttribute('data-uifn-portal-id', 'test-related');
    const backgroundInWrapper = append(popovers, 'background-in-wrapper');
    backgroundInWrapper.setAttribute('aria-hidden', 'false');
    backgroundInWrapper.style.pointerEvents = 'auto';
    const lateTarget = document.createElement('div');
    app.append(lateTarget);

    const modal = openModal(dialog, document, dialog);
    expect(isolated(popovers, related, backgroundInWrapper)).toEqual([false, false, true]);
    expect(lateTarget.hasAttribute('aria-hidden')).toBe(false);
    expect(lateTarget.inert).toBeFalsy();

    const latePopup = append(lateTarget, 'late');
    latePopup.setAttribute('data-uifn-portal-id', 'test-late');
    expect(lateTarget.style.pointerEvents).toBe('');
    modal.destroy();

    expect(backgroundInWrapper.getAttribute('aria-hidden')).toBe('false');
    expect(backgroundInWrapper.inert).toBe(false);
    expect(backgroundInWrapper.style.pointerEvents).toBe('auto');
  });

  it('keeps isolating lower modals in a shared container', () => {
    const overlays = append(app, 'overlays');
    const scope = createUIFnDomScope({ root: document });
    scopes.push(scope);
    const manager = createUIFnModalManager(scope);
    const lower = append(overlays, 'lower');
    lower.setAttribute('data-uifn-portal-id', 'test-lower');
    manager.acquire({ content: append(lower, 'lower-content'), portalNode: lower, lockScroll: false });
    const upper = append(overlays, 'upper');
    const modal = manager.acquire({ content: append(upper, 'upper-content'), portalNode: upper, lockScroll: false });
    expect(isolated(lower, upper)).toEqual([true, false]);
    modal.destroy();
    expect(isolated(lower)).toEqual([false]);
  });

  it('isolates the siblings on both sides of a shadow root', () => {
    const main = append(app, 'main');
    const shadowMain = append(shadow, 'shadow-main');
    const wrapper = append(shadow, 'wrapper');
    const sibling = append(wrapper, 'sibling');
    const portal = append(wrapper, 'portal');
    openModal(append(portal, 'content'), document, portal);
    expect(isolated(background, main, shadowMain, sibling)).toEqual([true, true, true, true]);
    expect(isolated(app, host, wrapper, portal)).toEqual([false, false, false, false]);
  });

  it('stays below the scope root', () => {
    const main = append(app, 'main');
    const nested = append(app, 'nested');
    const inside = append(nested, 'inside');
    const portal = append(append(nested, 'overlays'), 'portal');
    openModal(append(portal, 'content'), nested, portal);
    expect(isolated(inside)).toEqual([true]);
    expect(isolated(main, background)).toEqual([false, false]);
  });

  it('uses only the scope root while the portal sits in a detached fragment', () => {
    const fragment = document.createDocumentFragment();
    const portal = append(fragment, 'portal');
    openModal(append(portal, 'content'), document, portal);
    expect(isolated(background, app, portal)).toEqual([true, true, false]);
  });

  it('leaves the parts next to a modal that is not portaled alone', () => {
    const backdrop = append(app, 'backdrop');
    openModal(append(app, 'content'));
    expect(isolated(background, backdrop)).toEqual([true, false]);
  });
});
