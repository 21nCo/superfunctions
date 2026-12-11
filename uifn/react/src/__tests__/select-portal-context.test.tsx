import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { Select } from '../index';

// React portals Select content itself; the popup must still carry its root's size and the
// nearest density, which styled CSS reads to size the rows.
const styled = (part: string) => ({ 'data-uifn-component': 'select', 'data-uifn-part': part });
const items = [{ value: 'alpha', label: 'Alpha' }];
let root: Root | null = null;

async function renderSelect(contentProps: Record<string, string> = {}) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <div data-uifn-density="compact">
        <Select defaultOpen defaultValue="alpha" items={items} {...styled('root')} data-uifn-size="lg">
          <Select.Trigger {...styled('trigger')}>Role</Select.Trigger>
          <Select.Content {...styled('content')} {...contentProps}>
            <Select.Item value="alpha" {...styled('item')}>Alpha</Select.Item>
          </Select.Content>
        </Select>
      </div>,
    );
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
});
