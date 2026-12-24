import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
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
