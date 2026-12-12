import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { createUIFnDomScope, createUIFnPortal } from '@uifn/dom';
import { Combobox, Select } from '../index';

// React portals Select content itself; the popup must still carry its root's size and the
// nearest density, which styled CSS reads to size the rows.
const styled = (part: string) => ({ 'data-uifn-component': 'select', 'data-uifn-part': part });
const items = [{ value: 'alpha', label: 'Alpha' }];
let root: Root | null = null;

function selectTree(size: string, contentProps: Record<string, string>, withPositioner: boolean) {
  const content = (
    <Select.Content {...styled('content')} {...contentProps}>
      <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
    </Select.Content>
  );
  return (
    <div data-uifn-density="compact">
      <Select defaultOpen defaultValue="alpha" items={items} {...styled('root')} data-uifn-size={size}>
        <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
        {withPositioner ? <Select.Positioner {...styled('positioner')}>{content}</Select.Positioner> : content}
      </Select>
    </div>
  );
}

async function renderSelect(contentProps: Record<string, string> = {}, withPositioner = false) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(selectTree('lg', contentProps, withPositioner));
  });
  return document.querySelector<HTMLElement>('[role="listbox"]')!;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('React Select portal context', () => {
  it('reads committed render callback size and wrapper density when the popup is reused', async () => {
    const children = (
      <>
        <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
        <Select.Content {...styled('content')}>
          <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
        </Select.Content>
      </>
    );
    const tree = (size: string, density: string) => (
      <div data-uifn-density={density}>
        <Select defaultOpen items={items} render={({ props }) => <div {...props} {...styled('root')} data-uifn-size={size} />}>
          {children}
        </Select>
      </div>
    );
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(tree('sm', 'compact')));
    const content = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(content.getAttribute('data-uifn-portal-size')).toBe('sm');
    expect(content.getAttribute('data-uifn-portal-density')).toBe('compact');
    await act(async () => root!.render(tree('lg', 'spacious')));
    expect(content.getAttribute('data-uifn-portal-size')).toBe('lg');
    expect(content.getAttribute('data-uifn-portal-density')).toBe('spacious');
  });

  it('carries a headless root\'s explicit size onto styled portalled content', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <Select defaultOpen defaultValue="alpha" items={items} data-uifn-size="lg">
          <Select.Trigger>Role</Select.Trigger>
          <Select.Content {...styled('content')}>
            <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
          </Select.Content>
        </Select>,
      );
    });
    const content = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(content.getAttribute('data-uifn-portal-size')).toBe('lg');
  });

  it('carries the root size and the ancestor density onto the portalled content', async () => {
    const content = await renderSelect();
    expect(content.parentElement).toBe(document.body);
    expect(content.getAttribute('data-uifn-portal-size')).toBe('lg');
    expect(content.getAttribute('data-uifn-portal-density')).toBe('compact');
  });

  it('keeps a density the caller sets on the content', async () => {
    const content = await renderSelect({ 'data-uifn-density': 'spacious' });
    expect(content.getAttribute('data-uifn-density')).toBe('spacious');
  });

  it('inherits size when an existing popup gains its styled component attribute', async () => {
    const content = await renderSelect({ 'data-uifn-component': '' });
    expect(content.hasAttribute('data-uifn-portal-size')).toBe(false);
    await act(async () => root!.render(selectTree('lg', styled('content'), false)));
    expect(content.getAttribute('data-uifn-portal-size')).toBe('lg');
  });

  it('follows a root size changed while the popup is open', async () => {
    const content = await renderSelect();
    await act(async () => {
      root!.render(selectTree('sm', {}, false));
    });
    expect(content.getAttribute('data-uifn-portal-size')).toBe('sm');
  });

  it('carries the context onto a portalled positioner', async () => {
    const content = await renderSelect({}, true);
    const positioner = content.closest<HTMLElement>('[data-uifn-part="positioner"]')!;
    expect(positioner.parentElement).toBe(document.body);
    expect(positioner.getAttribute('data-uifn-portal-size')).toBe('lg');
    expect(positioner.getAttribute('data-uifn-portal-density')).toBe('compact');
  });

  it('follows a root size change when React reuses the popup element', async () => {
    const stableContent = (
      <Select.Content {...styled('content')}>
        <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
      </Select.Content>
    );
    const tree = (size: string) => (
      <Select defaultOpen defaultValue="alpha" items={items} {...styled('root')} data-uifn-size={size}>
        <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
        {stableContent}
      </Select>
    );
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(tree('sm')));
    const content = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(content.getAttribute('data-uifn-portal-size')).toBe('sm');
    await act(async () => root!.render(tree('lg')));
    expect(content.getAttribute('data-uifn-portal-size')).toBe('lg');
  });

  it('keeps a density declared by a host composed through asChild', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <div data-uifn-density="compact">
          <Select defaultOpen defaultValue="alpha" items={items} {...styled('root')}>
            <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
            <Select.Content {...styled('content')} asChild>
              <div data-uifn-density="spacious">
                <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
              </div>
            </Select.Content>
          </Select>
        </div>,
      );
    });
    expect(document.querySelector('[role="listbox"]')!.getAttribute('data-uifn-density')).toBe('spacious');
  });

  it('follows a root density change when React reuses the popup element', async () => {
    const stableContent = (
      <Select.Content {...styled('content')}>
        <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
      </Select.Content>
    );
    const tree = (density: string) => (
      <Select defaultOpen defaultValue="alpha" items={items} {...styled('root')} data-uifn-density={density}>
        <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
        {stableContent}
      </Select>
    );
    const host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(tree('compact')));
    const content = document.querySelector<HTMLElement>('[role="listbox"]')!;
    expect(content.getAttribute('data-uifn-portal-density')).toBe('compact');
    await act(async () => root!.render(tree('spacious')));
    expect(content.getAttribute('data-uifn-portal-density')).toBe('spacious');
  });

  it('follows density after moving the mounted Select to a different ancestor', async () => {
    const compact = document.createElement('div');
    const spacious = document.createElement('div');
    const host = document.createElement('div');
    compact.setAttribute('data-uifn-density', 'compact');
    spacious.setAttribute('data-uifn-density', 'spacious');
    compact.append(host);
    document.body.append(compact, spacious);
    root = createRoot(host);
    await act(async () => root!.render(
      <Select defaultOpen items={items}>
        <Select.Trigger>Role</Select.Trigger>
        <Select.Content><Select.Item value="alpha">Alpha</Select.Item></Select.Content>
      </Select>,
    ));
    const content = document.querySelector('[role="listbox"]')!;
    expect(content.getAttribute('data-uifn-portal-density')).toBe('compact');
    await act(async () => { spacious.append(host); });
    expect(content.getAttribute('data-uifn-portal-density')).toBe('spacious');
    await act(async () => { spacious.removeAttribute('data-uifn-density'); });
    expect(content.hasAttribute('data-uifn-portal-density')).toBe(false);
  });
});

it('preserves explicit popup attributes that equal the values the DOM portal carried', () => {
  const scope = createUIFnDomScope({ root: document });
  const origin = document.createElement('div');
  const popup = document.createElement('div');
  Object.assign(origin.dataset, { uifnComponent: 'select', uifnPart: 'root', uifnSize: 'lg' });
  popup.dataset.uifnComponent = 'select';
  origin.setAttribute('data-uifn-density', 'compact');
  origin.append(popup);
  document.body.append(origin);
  const portal = createUIFnPortal(scope, { id: 'pinned-popup', node: popup });
  try {
    expect(popup.dataset.uifnPortalSize).toBe('lg');
    expect(popup.dataset.uifnPortalDensity).toBe('compact');
    popup.dataset.uifnSize = 'lg';
    popup.setAttribute('data-uifn-density', 'compact');
    origin.dataset.uifnSize = 'sm';
    origin.setAttribute('data-uifn-density', 'spacious');
    portal.refreshContext();
    expect(popup.dataset.uifnSize).toBe('lg');
    expect(popup.getAttribute('data-uifn-density')).toBe('compact');
    portal.update({ disabled: true });
    expect(popup.dataset.uifnSize).toBe('lg');
    expect(popup.getAttribute('data-uifn-density')).toBe('compact');
    expect(popup.dataset.uifnPortalSize).toBeUndefined();
    expect(popup.dataset.uifnPortalDensity).toBeUndefined();
  } finally {
    portal.destroy();
    scope.destroy();
  }
});

it('installs popup behavior for a Combobox with only an Input', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <Combobox defaultOpen items={items}>
      <Combobox.Input />
      <Combobox.Content><Combobox.Item value="alpha">Alpha</Combobox.Item></Combobox.Content>
    </Combobox>,
  ));
  const content = document.querySelector<HTMLElement>('[role="listbox"]')!;
  expect(host.contains(content)).toBe(true);
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(content.hidden).toBe(true);
});

it('removes and remounts inline Combobox content without leaving a duplicate listbox', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const tree = (showContent: boolean) => (
    <Combobox defaultOpen items={items}>
      <Combobox.Input />
      {showContent && <Combobox.Content><Combobox.Item value="alpha">Alpha</Combobox.Item></Combobox.Content>}
    </Combobox>
  );
  await act(async () => root!.render(tree(true)));
  const content = host.querySelector('[role="listbox"]')!;
  await act(async () => root!.render(tree(false)));
  expect(content.isConnected).toBe(false);
  await act(async () => root!.render(tree(true)));
  expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1);
  expect(host.querySelector('[role="listbox"]')).not.toBe(content);
});

it.each([true, false])('keeps a triggerless Combobox open on internal pointer interaction (Control wrapper: %s)', async (withControl) => {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const controls = (
    <>
      <Combobox.Input />
      <Combobox.Clear data-testid="clear" />
    </>
  );
  await act(async () => root!.render(
    <Combobox defaultOpen defaultInputValue="Alpha" items={items}>
      <Combobox.Label>Role</Combobox.Label>
      {withControl ? <Combobox.Control>{controls}</Combobox.Control> : controls}
      <Combobox.Positioner data-testid="positioner">
        <Combobox.Content><Combobox.Item value="alpha">Alpha</Combobox.Item></Combobox.Content>
      </Combobox.Positioner>
    </Combobox>,
  ));
  const clear = host.querySelector<HTMLButtonElement>('[data-testid="clear"]')!;
  const label = host.querySelector('label')!;
  const positioner = host.querySelector('[data-testid="positioner"]')!;
  const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const pointerDown = (target: EventTarget) => act(async () => {
    target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, composed: true }));
  });
  expect(input.getAttribute('aria-labelledby')).toBe(label.id);
  for (const target of [label, input, clear, positioner]) {
    await pointerDown(target);
    expect(input.getAttribute('aria-expanded')).toBe('true');
  }
  expect(input.value).toBe('Alpha');
  await act(async () => clear.click());
  expect(input.value).toBe('');
  expect(input.getAttribute('aria-expanded')).toBe('true');
  await pointerDown(document.body);
  expect(input.getAttribute('aria-expanded')).toBe('false');
});
