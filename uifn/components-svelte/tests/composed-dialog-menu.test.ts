// @vitest-environment jsdom
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { acquireUIFnDomPlatformForAdapter } from '@uifn/dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverContainer, useSsrHarness } from '../../svelte/tests/ssr-support';
import { settle } from '../../svelte/tests/typing-support';
import DialogHarness from './fixtures/DialogHarness.svelte';
import Harness from './fixtures/DialogMenuHarness.svelte';
import TypelessTriggerHarness from './fixtures/TypelessTriggerHarness.svelte';

afterEach(() => cleanup());

const popups = () => document.getElementById('popups')!;
const menuButton = () => screen.getByRole('button', { name: 'Actions' });
const item = (name: string) => screen.getByRole('menuitem', { name });

it.each(['opens in the late target', 'cleans up while waiting'])('mounts a closed dialog with an unset target and %s', async (outcome) => {
  const lease = acquireUIFnDomPlatformForAdapter({ root: document });
  const { scope } = lease.platform;
  const resources = scope.resources();
  let target: HTMLElement | null = null;
  const container = vi.fn(() => target);
  const { unmount, container: origin } = render(DialogHarness, { container });
  const host = document.body.appendChild(document.createElement('div'));
  try {
    await settle();
    expect(container).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[data-uifn-portal-id]')).toBeNull();
    expect(scope.resources().portal).toBe(resources.portal + 1);
    if (outcome === 'opens in the late target') {
      target = host;
      await fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
      await settle();
      expect(host.contains(screen.getByRole('dialog', { name: 'Edit profile' }))).toBe(true);
    }
    unmount();
    target = host;
    const resolutions = container.mock.calls.length;
    await settle();
    expect(container).toHaveBeenCalledTimes(resolutions);
    expect(host.childNodes).toHaveLength(0);
    expect(origin.childNodes).toHaveLength(0);
    expect(scope.resources().portal).toBe(resources.portal);
    lease.release();
    expect(scope.destroyed).toBe(true);
    expect(scope.resources()).toEqual(resources);
  } finally {
    cleanup();
    host.remove();
    lease.release();
  }
});

it.each([
  ['a dialog commit', 'Edit account'],
  ['a host insertion alone', 'Edit profile'],
])('keeps an opened dialog out of the document until placement after %s', async (arrival, title) => {
  const host = document.createElement('div');
  const { rerender } = render(DialogHarness, { container: () => host.isConnected ? host : null });
  try {
    await settle();
    const trigger = screen.getByRole('button', { name: 'Edit' });
    trigger.focus();
    await fireEvent.click(trigger);
    await settle();
    expect(screen.getByTestId('open').textContent).toBe('open');
    expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
    expect(document.querySelector('[data-scope="dialog"][data-part="backdrop"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    document.body.append(host);
    if (arrival === 'a dialog commit') await rerender({ title });
    await settle();
    const dialog = screen.getByRole('dialog', { name: title });
    expect(host.contains(dialog)).toBe(true);
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await settle();
    expect(screen.getByTestId('open').textContent).toBe('closed');
    expect(document.activeElement).toBe(trigger);
  } finally {
    cleanup();
    host.remove();
  }
});

describe('composed Dialog and Menu custom triggers', () => {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/dialog-menu-ssr-entry.ts');
  const { renderSsr, hydrateStrict } = useSsrHarness(entry, 'renderDialogMenu', Harness);

  it.each([['dialog', 'Edit', 'Settings'], ['menu', 'Actions', 'Actions']])(
    'connects the app button to the %s on the server and restores focus after hydration',
    async (role, name, title) => {
      const container = serverContainer(renderSsr({}));
      const trigger = screen.getByRole('button', { name });
      const popup = screen.getByRole(role, { hidden: true });
      expect(screen.queryByText(/Default/)).toBeNull();
      expect(trigger.getAttribute('aria-haspopup')).toBe(role);
      expect(trigger.getAttribute('aria-controls')).toBe(popup.id);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      const { assertQuiet } = hydrateStrict(container, {});
      await settle();
      trigger.focus();
      await fireEvent.click(trigger);
      await settle();
      expect(screen.getByRole(role, { name: title })).toBe(popup);
      expect(popups().contains(popup)).toBe(true);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      await waitFor(() => expect(popup.contains(document.activeElement)).toBe(true));
      await fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
      await settle();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(trigger);
      assertQuiet();
    },
  );
});

it('uses a replacement link as the trigger without following its fallback address', async () => {
  const { rerender } = render(Harness, {});
  await settle();
  await rerender({ link: true });
  await settle();
  const link = screen.getByRole('link', { name: 'Actions' });
  expect(link.getAttribute('href')).toBe('#fallback');
  expect(await fireEvent.click(link)).toBe(false);
  await settle();
  expect(link.getAttribute('aria-controls')).toBe(screen.getByRole('menu').id);
  await fireEvent.click(item('Delete'));
  await settle();
  expect(document.activeElement).toBe(link);
});

it('mounts Tooltip.Positioner in the requested container', async () => {
  render(Harness, {});
  await settle();
  await fireEvent.focus(screen.getByRole('button', { name: 'Copy' }));
  await waitFor(() => expect(popups().contains(screen.getByRole('tooltip'))).toBe(true));
});

it('keeps the default placement and repositions an open menu', async () => {
  const { rerender } = render(Harness, {});
  await settle();
  await fireEvent.click(menuButton());
  await settle();
  const positioner = screen.getByRole('menu').parentElement!;
  const placement = () => [positioner.dataset.side, positioner.dataset.align];
  await waitFor(() => expect(placement()).toEqual(['bottom', 'start']));
  await rerender({ placement: 'top-end' });
  await waitFor(() => expect(placement()).toEqual(['top', 'end']));
});

it.each(['click', 'Enter', 'modified click', 'middle click'])('selects a native link once on %s', async (activation) => {
  const onSelect = vi.fn();
  render(Harness, { onSelect });
  await settle();
  await fireEvent.click(menuButton());
  await settle();
  const guide = item('Guide');
  expect(guide.tagName).toBe('A');
  expect(['href', 'target', 'rel'].map((key) => guide.getAttribute(key))).toEqual(['#guide', '_self', 'help']);
  expect(guide.hasAttribute('data-tone')).toBe(false);
  expect(item('Delete').dataset.tone).toBe('danger');
  const blocked = item('Blocked');
  expect(blocked.hasAttribute('href')).toBe(false);
  expect(blocked.getAttribute('aria-disabled')).toBe('true');
  await fireEvent.click(blocked);
  await fireEvent(blocked, new MouseEvent('auxclick', { button: 1, bubbles: true }));
  blocked.focus();
  await fireEvent.keyDown(blocked, { key: 'Enter' });
  expect(onSelect).not.toHaveBeenCalled();
  if (activation === 'Enter') {
    guide.focus();
    await fireEvent.keyDown(guide, { key: 'Enter' });
  } else if (activation === 'middle click') {
    expect(await fireEvent(guide, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))).toBe(true);
  } else {
    expect(await fireEvent.click(guide, { ctrlKey: activation === 'modified click' })).toBe(true);
  }
  await settle();
  expect(onSelect).toHaveBeenCalledExactlyOnceWith('guide', expect.objectContaining({ href: '#guide' }));
  expect(menuButton().getAttribute('aria-expanded')).toBe('false');
});

it.each([
  ['dialog', 'Edit'],
  ['menu', 'Actions'],
  ['dialog', 'Edit profile'],
  ['menu', 'More actions'],
])('opens the %s from "%s", a button without a type, and does not submit its form', async (role, name) => {
  const onsubmit = vi.fn((event: SubmitEvent) => event.preventDefault());
  render(TypelessTriggerHarness, { onsubmit });
  await settle();
  const button = screen.getByRole('button', { name });
  await fireEvent.click(button);
  await settle();
  expect(screen.getByRole(role)).toBeTruthy();
  await fireEvent.click(button);
  await settle();
  expect(screen.queryByRole(role)).toBeNull();
  expect(onsubmit).not.toHaveBeenCalled();
});
