import { expect, vi } from 'vitest';
import { createEditor } from '@mdfn/core';
import { createMarkdownProjector } from '@mdfn/markdown';

export function createToolbarFocusFixture() {
  const host = document.body.appendChild(document.createElement('div'));
  const shadow = host.attachShadow({ mode: 'open' });
  const target = shadow.appendChild(document.createElement('div'));
  const controller = createEditor({ markdown: '# Formatting', projector: createMarkdownProjector() });
  const groups = [
    { id: 'format', label: 'Format', actions: [
      { id: 'action', label: 'First' },
      { id: 'unavailable', label: 'Unavailable', disabled: true },
    ] },
    { id: 'additional', label: 'Additional', actions: [{ id: 'action', label: 'Last' }] },
  ];
  return { target, props: { controller, groups }, cleanup() { controller.destroy(); host.remove(); } };
}

export async function checkToolbarFocus(
  target: HTMLElement,
  update: (action: () => void) => PromiseLike<unknown> = async (action) => action(),
): Promise<void> {
  const toolbar = target.querySelector('[role="toolbar"]')!;
  const [first, unavailable, last] = Array.from(toolbar.querySelectorAll('button'));
  expect(toolbar.querySelectorAll('button')).toHaveLength(3);
  expect(unavailable.disabled).toBe(true);
  await vi.waitFor(() => expect([first.tabIndex, unavailable.tabIndex, last.tabIndex]).toEqual([0, -1, -1]));

  const root = target.getRootNode() as ShadowRoot;
  await update(() => first.focus());
  const moves = [['ArrowRight', last], ['ArrowLeft', first], ['End', last], ['Home', first]] as const;
  for (const [key, next] of moves) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    await update(() => { root.activeElement!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(root.activeElement).toBe(next);
    await vi.waitFor(() => expect(toolbar.querySelectorAll('button[tabindex="0"]')[0]).toBe(next));
  }

  const editor = document.createElement('div');
  editor.contentEditable = 'true';
  editor.dataset.mdfnEditor = 'visual';
  editor.tabIndex = 0;
  const host = document.body.appendChild(document.createElement('div'));
  host.attachShadow({ mode: 'open' }).append(editor);
  try {
    await update(() => editor.focus());
    const mousedown = new MouseEvent('mousedown', { button: 0, bubbles: true, cancelable: true });
    first.dispatchEvent(mousedown);
    expect(mousedown.defaultPrevented).toBe(true);
    expect(host.shadowRoot?.activeElement).toBe(editor);
    const secondary = new MouseEvent('mousedown', { button: 2, bubbles: true, cancelable: true });
    first.dispatchEvent(secondary);
    expect(secondary.defaultPrevented).toBe(false);
  } finally {
    host.remove();
  }
}
