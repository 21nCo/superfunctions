// @vitest-environment node
import { JSDOM } from 'jsdom';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import ContextProbe from './fixtures/ContextProbe.svelte';
import StandaloneSidebarHarness from './fixtures/StandaloneSidebarHarness.svelte';

describe('sidebar navigation without AppShell', () => {
  it('server-renders an expanded navigation list with links, a button, an icon and a count', () => {
    const { body } = render(StandaloneSidebarHarness);
    const page = JSDOM.fragment(body);
    const workspace = page.querySelector('[role="group"]');
    const list = workspace?.querySelector(':scope > ul');
    const inbox = list?.querySelector(':scope > li > a[href="#inbox"]');

    expect(inbox?.getAttribute('aria-current')).toBe('page');
    expect(inbox?.getAttribute('aria-label')).toBe('Inbox, 3 unread');
    expect(inbox?.querySelector('[data-uifn-shell-part="sidebar-item-label"]')?.textContent).toBe('Inbox');
    expect(inbox?.querySelector('[aria-hidden="true"] svg')).toBeTruthy();
    expect(inbox?.querySelector('[data-uifn-shell-part="sidebar-item-badge"]')?.textContent?.trim()).toBe('3');
    expect(inbox?.hasAttribute('title')).toBe(false);
    expect(list?.querySelector(':scope > li > button[type="button"]')?.textContent?.trim()).toBe('Refresh');
    expect(page.querySelector('[data-visually-hidden]')).toBeNull();
    expect(workspace?.firstElementChild?.id).toBe(workspace?.getAttribute('aria-labelledby'));

    const projects = list?.querySelector(':scope > li > [role="group"]');
    const overview = projects?.querySelector(':scope > ul > li > a[href="#projects"]');
    expect(projects?.firstElementChild?.textContent).toBe('Projects');
    expect(overview?.textContent?.trim()).toBe('Overview');
  });

  it('keeps getShellContext strict', () => {
    expect(() => render(ContextProbe, { props: { oncontext: vi.fn() } }).body)
      .toThrow('UIfn shell parts must be rendered inside <AppShell>.');
  });
});
