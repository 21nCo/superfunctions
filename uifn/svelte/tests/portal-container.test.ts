import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { UIFN_PORTAL_CONTAINER_CAPABILITY } from '@uifn/dom';
import PortalContainerHarness from './fixtures/PortalContainerHarness.svelte';

let given: HTMLElement;
let fallback: HTMLElement;

beforeEach(() => {
  given = document.createElement('div');
  given.id = 'given-container';
  fallback = document.createElement('div');
  document.body.append(given, fallback);
});

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

describe('Svelte portal containers', () => {
  it('keeps a modal Dialog usable when the environment default is a shadow root', async () => {
    const shadow = given.attachShadow({ mode: 'open' });
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: shadow } };
    render(PortalContainerHarness, { props: { primitive: 'Dialog', environment } });
    await waitFor(() => expect(fallback.getAttribute('aria-hidden')).toBe('true'));
    expect(given.getAttribute('aria-hidden')).toBeNull();
    shadow.querySelector<HTMLElement>('[role="dialog"] button')!.click();
    await waitFor(() => expect(fallback.getAttribute('aria-hidden')).toBeNull());
  });

  it('isolates the app around the nested container of a modal Dialog', async () => {
    const main = given.appendChild(document.createElement('main'));
    const container = given.appendChild(document.createElement('div'));
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: container } };
    render(PortalContainerHarness, { props: { primitive: 'Dialog', environment } });
    await waitFor(() => expect(main.getAttribute('aria-hidden')).toBe('true'));
    expect([given, container].map((element) => element.getAttribute('aria-hidden'))).toEqual([null, null]);
    container.querySelector<HTMLElement>('[role="dialog"] button')!.click();
    await waitFor(() => expect(main.getAttribute('aria-hidden')).toBeNull());
  });

  it.each(['Menu', 'Popover', 'Select'])('%s keeps its ARIA references while its container is detached', async (primitive) => {
    const container = document.createElement('div');
    const view = render(PortalContainerHarness, { props: { primitive, container } });
    const settle = async () => { for (let index = 0; index < 5; index += 1) await tick(); };
    await waitFor(() => expect(container.querySelector('[data-testid="portaled"]')).not.toBeNull());
    // A commit after the popup moved checks the reference targets again.
    await view.rerender({ triggerTitle: 'Open the popup' });
    await settle();
    const trigger = view.container.querySelector('[data-testid="trigger"]');
    const id = trigger?.getAttribute('aria-controls');
    expect(id).toBeTruthy();
    expect(container.querySelector(`[id="${id}"]`)).not.toBeNull();
    document.body.append(container);
    await settle();
    expect(trigger?.getAttribute('aria-controls')).toBe(id);
  });

  it.each(['Menu', 'Popover', 'Tooltip', 'Select', 'Dialog'])('%s mounts in its container, else in the environment default', async (primitive) => {
    const environment = { capabilities: { [UIFN_PORTAL_CONTAINER_CAPABILITY]: fallback } };
    const view = render(PortalContainerHarness, { props: { primitive, environment } });
    await tick();
    const portaled = document.querySelector('[data-testid="portaled"]');
    expect(portaled?.parentElement).toBe(fallback);
    for (const container of [given, '#given-container', () => given]) {
      await view.rerender({ container });
      await tick();
      expect(portaled?.parentElement).toBe(given);
      await view.rerender({ container: undefined });
      await tick();
      expect(portaled?.parentElement).toBe(fallback);
    }
  });
});
