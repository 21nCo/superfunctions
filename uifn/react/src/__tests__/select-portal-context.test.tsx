import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Select } from '../index';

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
  it('carries the root size and the ancestor density onto the portalled content', async () => {
    const content = await renderSelect();
    expect(content.parentElement).toBe(document.body);
    expect(content.getAttribute('data-uifn-size')).toBe('lg');
    expect(content.getAttribute('data-uifn-density')).toBe('compact');
  });

  it('keeps a density the caller sets on the content', async () => {
    const content = await renderSelect({ 'data-uifn-density': 'spacious' });
    expect(content.getAttribute('data-uifn-density')).toBe('spacious');
  });

  it('follows a root size changed while the popup is open', async () => {
    const content = await renderSelect();
    await act(async () => {
      root!.render(selectTree('sm', {}, false));
    });
    expect(content.getAttribute('data-uifn-size')).toBe('sm');
  });

  it('carries the context onto a portalled positioner', async () => {
    const content = await renderSelect({}, true);
    const positioner = content.closest<HTMLElement>('[data-uifn-part="positioner"]')!;
    expect(positioner.parentElement).toBe(document.body);
    expect(positioner.getAttribute('data-uifn-size')).toBe('lg');
    expect(positioner.getAttribute('data-uifn-density')).toBe('compact');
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
    expect(content.getAttribute('data-uifn-size')).toBe('sm');
    await act(async () => root!.render(tree('lg')));
    expect(content.getAttribute('data-uifn-size')).toBe('lg');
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
    expect(content.getAttribute('data-uifn-density')).toBe('compact');
    await act(async () => root!.render(tree('spacious')));
    expect(content.getAttribute('data-uifn-density')).toBe('spacious');
  });
});
